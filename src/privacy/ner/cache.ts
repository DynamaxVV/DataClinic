import {createHash} from 'node:crypto';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import type {PiiKind} from '../../contracts/privacy.js';
export interface NerSpan {kind:PiiKind;start:number;end:number;confidence:number}
const kinds=new Set(['PHONE','EMAIL','ID_CARD','BANK_CARD','NAME','ADDRESS','ACCOUNT']);
export function checkedSpans(value:unknown,length:number):NerSpan[]{
 if(!Array.isArray(value))throw new Error('Invalid local NER output');
 return value.map(s=>{if(!s||!kinds.has(s.kind)||!Number.isInteger(s.start)||!Number.isInteger(s.end)||s.start<0||s.end<=s.start||s.end>length||!Number.isFinite(s.confidence)||s.confidence<0||s.confidence>1)throw new Error('Invalid local NER span');return {kind:s.kind,start:s.start,end:s.end,confidence:s.confidence};});
}
export class NerCache {
 constructor(private readonly dir:string,private readonly namespace:string){}
 private path(text:string){return join(this.dir,createHash('sha256').update(this.namespace).digest('hex'),createHash('sha256').update(text).digest('hex')+'.json');}
 async get(text:string):Promise<NerSpan[]|undefined>{try{return checkedSpans(JSON.parse(await readFile(this.path(text),'utf8')),text.length);}catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return;throw new Error('Invalid local NER cache');}}
 async set(text:string,spans:NerSpan[]):Promise<void>{const path=this.path(text);await mkdir(join(path,'..'),{recursive:true});await writeFile(path,JSON.stringify(checkedSpans(spans,text.length)),{mode:0o600});}
}
