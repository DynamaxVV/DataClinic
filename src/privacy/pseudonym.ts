import {createHmac,createHash,randomBytes} from 'node:crypto';
import {constants} from 'node:fs';
import {open} from 'node:fs/promises';
import type {PiiKind,PrivacyDecision} from '../contracts/privacy.js';
import {ContractError} from '../contracts/envelope.js';
export async function loadOrCreateKey(path:string):Promise<Buffer>{
 try {const f=await open(path,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);try{await f.writeFile(randomBytes(32));}finally{await f.close();}}catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e;}
 const f=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
 try{const stat=await f.stat();if(!stat.isFile()||(stat.mode&0o777)!==0o600)throw new Error('Privacy key must be a regular file with mode 0600');const key=await f.readFile();if(key.length!==32)throw new Error('Privacy key must be 32 bytes');return key;}finally{await f.close();}
}
export function pseudonym(kind:PiiKind,value:string,key:Buffer):string {
 if(key.length<32)throw new Error('Privacy key must contain at least 32 bytes');
 const bytes=createHmac('sha256',key).update(kind).update(Buffer.from([0])).update(value).digest();
 let bits=0,acc=0,out='';for(const b of bytes.subarray(0,5)){acc=(acc<<8)|b;bits+=8;while(bits>=5){bits-=5;out+='abcdefghijklmnopqrstuvwxyz234567'[(acc>>>bits)&31];}}
 return `{{${kind}_${out}}}`;
}
/** Detect the unavoidable 40-bit truncation collision; never silently change cardinality. No raw-value reverse map. */
export function pseudonymizeColumn(values:readonly (string|null)[],kind:PiiKind,key:Buffer):(string|null)[]{
 const fingerprints=new Map<string,string>();
 return values.map(v=>{if(v===null)return null;const p=pseudonym(kind,v,key),hash=createHash('sha256').update(v).digest('hex');if(fingerprints.has(p)&&fingerprints.get(p)!==hash)throw new ContractError('OUTBOUND_BLOCKED','Pseudonym collision');fingerprints.set(p,hash);return p;});
}
export function applyColumnDecision(values:readonly (string|null)[],kind:PiiKind,decision:PrivacyDecision,key:Buffer,authorizeExpose?:()=>void):(string|null)[]|undefined {
 if(decision==='force_exclude')return undefined;
 if(decision==='pseudonymize')return pseudonymizeColumn(values,kind,key);
 if(decision!=='allow_expose'||!authorizeExpose)throw new ContractError('CAPABILITY_REQUIRED','Human capability required');
 authorizeExpose();return [...values];
}
