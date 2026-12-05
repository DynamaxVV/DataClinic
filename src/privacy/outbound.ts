import {createHash} from 'node:crypto';
import {mkdir,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import type {Detection} from '../contracts/privacy.js';
import {ContractError} from '../contracts/envelope.js';
import {PrivacyChain} from './index.js';
import {pseudonym} from './pseudonym.js';
import {mergeSpans} from './merge.js';
export type PrivacyAudit=Pick<Detection,'kind'|'by'> & {placeholder:string;len:number};
export interface OutboundDetector {detect(text:string,column?:string,freeText?:boolean):Promise<Detection[]>}
/** Output is the exact serialized string callers must send; never send the original object. */
export async function buildRedactedOutboundPayload(input:unknown,options:{key:Buffer;outDir:string;chain?:OutboundDetector;freeTextColumns?:ReadonlySet<string>}):Promise<{json:string;sha256:string;audit:PrivacyAudit[]}>{
 try{
  const chain=options.chain??new PrivacyChain(),audit:PrivacyAudit[]=[];
  // Snapshot JSON before traversing: reject getters/toJSON/non-JSON objects instead of running caller code twice.
  const validate=(v:unknown):void=>{if(v===null||typeof v==='string'||typeof v==='boolean'||typeof v==='number'&&Number.isFinite(v))return;if(typeof v!=='object'||!v||!Array.isArray(v)&&Object.getPrototypeOf(v)!==Object.prototype)throw new Error('Non-JSON payload');for(const d of Object.values(Object.getOwnPropertyDescriptors(v))){if(d.get||d.set)throw new Error('Accessor payload');validate(d.value);}};
  validate(input);const snapshot=JSON.parse(JSON.stringify(input));
  const scan=async(text:string,column:string)=>chain.detect(text,column,options.freeTextColumns?.has(column)??/备注|说明|办理记录/.test(column));
  const visit=async(v:any,column:string,transform:boolean):Promise<any>=>{
   if(v===null||typeof v==='boolean')return v;
   if(typeof v==='string'||typeof v==='number'){
    const text=String(v),spans=mergeSpans(await scan(text,column));if(!transform)return v;
    let out=text;for(const s of [...spans].reverse()){if(s.end>text.length)throw new Error('Invalid detector offset');const placeholder=pseudonym(s.kind,text.slice(s.start,s.end),options.key);audit.push({kind:s.kind,by:s.by,placeholder,len:s.end-s.start});out=out.slice(0,s.start)+placeholder+out.slice(s.end);}
    return spans.length?out:v;
   }
   if(Array.isArray(v))return Promise.all(v.map(x=>visit(x,column,transform)));
   const out=Object.create(null);for(const [k,x] of Object.entries(v)){const safeKey=await visit(k,'',transform);if(Object.hasOwn(out,safeKey))throw new Error('Redacted key collision');out[safeKey]=await visit(x,k,transform);}return out;
  };
  await visit(snapshot,'',false); // Register all known values before transforming any column.
  const payload=await visit(snapshot,'',true),json=JSON.stringify(payload);
  // Whole JSON catches metadata and keys too. Rewalk values with column context after serialization.
  if((await chain.detect(json,'',true)).length)throw new Error('Residual PII');
  const verify=async(v:any,column=''):Promise<void>=>{if(typeof v==='string'||typeof v==='number'){if((await scan(String(v),column)).length)throw new Error('Residual PII');}else if(Array.isArray(v)){for(const x of v)await verify(x,column);}else if(v&&typeof v==='object'){for(const [k,x] of Object.entries(v)){await verify(k);await verify(x,k);}}};
  await verify(JSON.parse(json));
  const sha256=createHash('sha256').update(json).digest('hex');
  await mkdir(options.outDir,{recursive:true});
  await writeFile(join(options.outDir,'outbound_payload.json'),json,{mode:0o600});
  await writeFile(join(options.outDir,'outbound_payload.sha256'),sha256+'\n',{mode:0o600});
  await writeFile(join(options.outDir,'outbound_audit.json'),JSON.stringify(audit),{mode:0o600});
  return {json,sha256,audit};
 }catch{throw new ContractError('OUTBOUND_BLOCKED','Outbound privacy checks failed');}
}
