import fs from 'node:fs';
import path from 'node:path';
import {inspect} from 'node:util';
import {createHash, randomUUID} from 'node:crypto';
import {Value} from 'typebox/value';
import {CommandSchema,CommandInputs,CommandDataSchemas,isJsonInput,CaseVersionSchema,AuditEntrySchema,ERROR_CODES,Principal,PRINCIPAL_ALLOWED_COMMANDS,ContractError,CapabilityAuthority,canonicalJson,type Command,type CommandName,type Envelope,type AuditEntry,type CapabilityBinding} from './contracts/index.js';
export type CommandHandler=(command:Command,principal:Principal)=>unknown|Promise<unknown>;
export interface EngineOptions {
 handlers?:Partial<Record<CommandName,CommandHandler>>;
 authority?:CapabilityAuthority;
 /** Append-only session chain; lock-synchronized across engines sharing a path. No raw command/PII is logged. */
 auditPath?:string;
}
const ZERO='0'.repeat(64);
const STALE_AUDIT_LOCK_MS=30_000;
const AUDIT_LOCK_WAIT_MS=2_000;
const hash=(v:unknown)=>createHash('sha256').update(canonicalJson(v)).digest('hex');
function sleepSync(ms:number):void {
 const sab=new SharedArrayBuffer(4);
 Atomics.wait(new Int32Array(sab),0,0,ms);
}
function isPidAlive(pid:number):boolean {
 if(!Number.isInteger(pid)||pid<=0) return false;
 try {process.kill(pid,0);return true;}
 catch(e){return (e as NodeJS.ErrnoException).code==='EPERM';}
}
function unlinkQuiet(file:string):void {
 try {fs.unlinkSync(file);}
 catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT') throw e;}
}
function inspectLockOwner(lockPath:string):{exists:boolean;livePid:boolean;stale:boolean} {
 try {
  const st=fs.statSync(lockPath);
  const now=Date.now();
  let parsedPid:number|undefined;
  try {
   const parsed=JSON.parse(fs.readFileSync(lockPath,'utf8')) as {pid?:unknown};
   if(typeof parsed.pid==='number' && Number.isInteger(parsed.pid) && parsed.pid>0) {
    parsedPid=parsed.pid;
   }
  } catch { /* corrupt or half-written lock file */ }
  if(parsedPid!==undefined) {
   if(isPidAlive(parsedPid)) return {exists:true,livePid:true,stale:false};
   return {exists:true,livePid:false,stale:true};
  }
  return {exists:true,livePid:false,stale:now-st.mtimeMs>STALE_AUDIT_LOCK_MS};
 } catch(e) {
  if((e as NodeJS.ErrnoException).code==='ENOENT') return {exists:false,livePid:false,stale:false};
  return {exists:true,livePid:false,stale:false};
 }
}
function unlinkOwnedLockFile(lockPath:string,expectedToken:string):void {
 try {
  const raw=fs.readFileSync(lockPath,'utf8');
  const parsed=JSON.parse(raw) as {lockToken?:unknown};
  if(parsed.lockToken===expectedToken) unlinkQuiet(lockPath);
 } catch {
  // Lock already cleaned up or replaced by another owner
 }
}
function tryRecoverStaleAuditLock(lockPath:string):boolean {
 // Fast pre-check before touching the recovery mutex
 const pre=inspectLockOwner(lockPath);
 if(!pre.exists) return true;
 if(pre.livePid || !pre.stale) return false;

 // Serialize stale-lock inspection + unlink via a short-lived exclusive `.recovery` mutex
 // so two concurrent processes can never both inspect a dead lock and unlink a racing winner's new live lock.
 const recoveryPath=`${lockPath}.recovery`;
 const recoveryToken=randomUUID();
 let recFd:number|undefined;
 try {
  recFd=fs.openSync(recoveryPath,'wx',0o600);
 } catch(e) {
  if((e as NodeJS.ErrnoException).code!=='EEXIST') return false;
  const recState=inspectLockOwner(recoveryPath);
  if(recState.livePid || !recState.stale) return false;
  unlinkQuiet(recoveryPath);
  try {
   recFd=fs.openSync(recoveryPath,'wx',0o600);
  } catch {
   return false;
  }
 }
 try {
  fs.writeFileSync(recFd,JSON.stringify({pid:process.pid,lockToken:recoveryToken,createdAt:new Date().toISOString()}));
  fs.fsyncSync(recFd);
  fs.closeSync(recFd);
  recFd=undefined;
  // Re-inspect lockPath under the recovery mutex before unlinking
  const post=inspectLockOwner(lockPath);
  if(!post.exists) return true;
  if(post.livePid || !post.stale) return false;
  unlinkQuiet(lockPath);
  return true;
 } finally {
  if(recFd!==undefined) {
   try {fs.closeSync(recFd);} catch { /* ignore */ }
  }
  unlinkOwnedLockFile(recoveryPath,recoveryToken);
 }
}
function withAuditFileLock<T>(auditPath:string,fn:()=>T):T {
 fs.mkdirSync(path.dirname(auditPath),{recursive:true});
 const lockPath=`${auditPath}.lock`;
 const lockToken=randomUUID();
 const deadline=Date.now()+AUDIT_LOCK_WAIT_MS;
 let fd:number|undefined;
 while(fd===undefined) {
  try {
   fd=fs.openSync(lockPath,'wx',0o600);
  } catch(e) {
   if((e as NodeJS.ErrnoException).code!=='EEXIST') throw e;
   if(tryRecoverStaleAuditLock(lockPath)) continue;
   if(Date.now()>=deadline) throw new ContractError('STALE_CASE_VERSION','Audit log busy; retry shortly');
   sleepSync(15);
  }
 }
 try {
  fs.writeFileSync(fd,JSON.stringify({pid:process.pid,lockToken,createdAt:new Date().toISOString()}));
  fs.fsyncSync(fd);
  return fn();
 } finally {
  try {fs.closeSync(fd);} finally {
   try {
    const raw=fs.readFileSync(lockPath,'utf8');
    const parsed=JSON.parse(raw) as {lockToken?:unknown};
    if(parsed.lockToken===lockToken) unlinkQuiet(lockPath);
   } catch {
    // Lock already cleaned up or replaced by another owner
   }
  }
 }
}
function reservedJtiPathFor(auditPath:string):string {
 return `${auditPath}.jti-reserved.json`;
}
function readReservedJtis(auditPath:string):Record<string,number> {
 const file=reservedJtiPathFor(auditPath);
 if(!fs.existsSync(file)) return {};
 try {
  const parsed=JSON.parse(fs.readFileSync(file,'utf8')) as unknown;
  if(!parsed || typeof parsed!=='object' || Array.isArray(parsed)) return {};
  const out:Record<string,number>={};
  for(const [k,v] of Object.entries(parsed as Record<string,unknown>)) {
   if(typeof k==='string' && k.length>0 && typeof v==='number' && Number.isFinite(v)) {
    out[k]=v;
   }
  }
  return out;
 } catch {
  return {};
 }
}
function writeReservedJtisAtomic(auditPath:string,map:Record<string,number>):void {
 const file=reservedJtiPathFor(auditPath);
 // CapabilityPayload.exp is Unix epoch seconds (see CapabilityAuthority in contracts/envelope.ts).
 const nowSec=Math.floor(Date.now()/1000);
 const pruned:Record<string,number>={};
 for(const [jti,exp] of Object.entries(map)) {
  if(exp>nowSec) pruned[jti]=exp;
 }
 if(Object.keys(pruned).length===0) {
  unlinkQuiet(file);
  return;
 }
 const tmp=`${file}.${process.pid}.${randomUUID()}.tmp`;
 let fd:number|undefined;
 try {
  fd=fs.openSync(tmp,'wx',0o600);
  fs.writeFileSync(fd,JSON.stringify(pruned),'utf8');
  fs.fsyncSync(fd);
  fs.closeSync(fd);
  fd=undefined;
  fs.renameSync(tmp,file);
 } finally {
  try {if(fd!==undefined) fs.closeSync(fd);} finally {unlinkQuiet(tmp);}
 }
}
/** Hash arbitrary rejected input without serializing its raw contents into the audit file. */
export function safeRequestHash(input:unknown):string {
 let encoded:string;
 try {
  if(!isJsonInput(input)) throw new TypeError('Non-JSON input');
  encoded=canonicalJson(input);
 }
 catch {
  try { encoded=inspect(input,{sorted:true,depth:20,customInspect:false,getters:false}); }
  catch { encoded='[uninspectable non-JSON request]'; }
 }
 return createHash('sha256').update(encoded).digest('hex');
}
export class DataClinicEngine {
 private readonly handlers:Partial<Record<CommandName,CommandHandler>>;
 private readonly authority:CapabilityAuthority;
 private readonly entries:AuditEntry[]=[];
 private queue:Promise<unknown>=Promise.resolve();
 constructor(private readonly options:EngineOptions={}) {
  this.authority=options.authority??new CapabilityAuthority();
  this.handlers={scan:defaultScan,compile:defaultCompile,query:async()=>{throw new ContractError('QUERY_REJECTED','Open a verified gate before querying');},...options.handlers};
  this.reloadAuditTail();
 }
 private reloadAuditTail():void {
  if(!this.options.auditPath) return;
  const reserved=readReservedJtis(this.options.auditPath);
  const reservedKeys=Object.keys(reserved);
  if(reservedKeys.length>0) this.authority.restoreConsumed(reservedKeys);
  if(!fs.existsSync(this.options.auditPath)) return;
  const lines=fs.readFileSync(this.options.auditPath,'utf8').split(/\r?\n/).filter(Boolean);
  if(lines.length<this.entries.length) throw new ContractError('CHAIN_BROKEN','Engine audit log was truncated');
  for(let i=this.entries.length;i<lines.length;i+=1){
   let entry:AuditEntry;
   try {entry=JSON.parse(lines[i]) as AuditEntry;}
   catch {throw new ContractError('CHAIN_BROKEN','Invalid JSON in engine audit chain');}
   if(!Value.Check(AuditEntrySchema,entry)) throw new ContractError('CHAIN_BROKEN','Invalid engine audit entry');
   const {entryHash,...body}=entry;
   if(entry.seq!==this.entries.length+1||entry.previousHash!==(this.entries.at(-1)?.entryHash??ZERO)||hash(body)!==entryHash) throw new ContractError('CHAIN_BROKEN','Invalid engine audit chain');
   this.entries.push(entry);
   if(entry.jti)this.authority.restoreConsumed([entry.jti]);
  }
 }
 get auditEntries():readonly AuditEntry[]{return structuredClone(this.entries);}
 execute(command:unknown,principal:Principal):Promise<Envelope<unknown>> {
  // Serialize capability consumption and audit append even when callers issue concurrent requests.
  const result=this.queue.then(()=>this.run(command,principal));
  this.queue=result.catch(()=>{}); return result;
 }
 private async run(input:unknown,principal:Principal):Promise<Envelope<unknown>> {
  let data:unknown, error:{code:import('./contracts/envelope.js').ErrorCode;message:string;detail?:unknown}|undefined,jti:string|undefined;
  let name='invalid';
  try {
   if(!isJsonInput(input)) throw new ContractError('SCHEMA_INVALID','Command must contain JSON data only');
   const rawType=input && typeof input==='object' ? (input as Record<string,unknown>).type : undefined;
   if(typeof rawType==='string' && Object.hasOwn(CommandInputs,rawType)) name=rawType;
   if(!Value.Check(Principal,principal)) throw new ContractError('CAPABILITY_REQUIRED','Unknown surface principal');
   if(!Value.Check(CommandSchema,input)) throw new ContractError('SCHEMA_INVALID','Command does not match its contract');
   const command=input as Command;
   if(!PRINCIPAL_ALLOWED_COMMANDS[principal].includes(command.type)) throw new ContractError('CAPABILITY_REQUIRED','Command is not allowed for this principal');
   if(command.type==='commit_rule' && command.force && command.stage==='enforced') throw new ContractError('ILLEGAL_TRANSITION','Force commit to canary first, then enforce with a separate enforce_rule capability');
   const binding=this.capabilityBinding(command);
   if(binding){
    if(principal!=='human-operator'||!('capabilityToken' in command)||!command.capabilityToken) throw new ContractError('CAPABILITY_REQUIRED','One-time human capability required');
    const token=command.capabilityToken;
    if(this.options.auditPath) {
     // Atomically reload committed+reserved JTIs, consume, and durably reserve jti under the file lock
     // BEFORE releasing the lock / running async handlers so concurrent engines can never double-consume.
     const auditPath=this.options.auditPath;
     jti=withAuditFileLock(auditPath,()=>{
      this.reloadAuditTail();
      const consumed=this.authority.consume(token,binding);
      const reserved=readReservedJtis(auditPath);
      reserved[consumed.jti]=consumed.exp;
      writeReservedJtisAtomic(auditPath,reserved);
      return consumed.jti;
     });
    } else {
     jti=this.authority.consume(token,binding).jti;
    }
   }
   const handler=this.handlers[command.type];
   if(!handler) throw new ContractError('ILLEGAL_TRANSITION',`Command '${command.type}' has no installed handler`);
   data=await handler(command,principal);
   if(!Value.Check(CommandDataSchemas[command.type],data)) throw new ContractError('SCHEMA_INVALID','Handler result does not match its output contract');
  }catch(e){
   const message=e instanceof Error?e.message:String(e);
   const known=ERROR_CODES.find(code=>message.startsWith(code+':'));
   error=e instanceof ContractError?{code:e.code,message,...(e.detail!==undefined?{detail:e.detail}:{})}:{code:known??(name==='query'?'QUERY_REJECTED':'SCHEMA_INVALID'),message};
  }
  const timestamp=new Date().toISOString();
  const auditPrincipal:Principal=Value.Check(Principal,principal)?principal:'downstream-agent';
  const requestHash=safeRequestHash(input);
  const appendEntry=():AuditEntry=>{
   const body={seq:this.entries.length+1,previousHash:this.entries.at(-1)?.entryHash??ZERO,timestamp,principal:auditPrincipal,command:name,requestHash,ok:!error,...(error?{errorCode:error.code}:{}),...(jti?{jti}:{})};
   const entry:AuditEntry={...body,entryHash:hash(body)};
   if(this.options.auditPath) {
    let needsNewline=false;
    if(fs.existsSync(this.options.auditPath)) {
     const st=fs.statSync(this.options.auditPath);
     if(st.size>0) {
      const checkFd=fs.openSync(this.options.auditPath,'r');
      try {const tail=Buffer.alloc(1);fs.readSync(checkFd,tail,0,1,st.size-1);needsNewline=tail[0]!==0x0a;}
      finally {fs.closeSync(checkFd);}
     }
    }
    const fd=fs.openSync(this.options.auditPath,'a',0o600);
    try {fs.writeSync(fd,`${needsNewline?'\n':''}${JSON.stringify(entry)}\n`,undefined,'utf8');fs.fsyncSync(fd);}
    finally {fs.closeSync(fd);}
    if(jti) {
     const reserved=readReservedJtis(this.options.auditPath);
     delete reserved[jti];
     writeReservedJtisAtomic(this.options.auditPath,reserved);
    }
   }
   this.entries.push(entry);
   return entry;
  };
  const entry=this.options.auditPath
   ? withAuditFileLock(this.options.auditPath,()=>{this.reloadAuditTail();return appendEntry();})
   : appendEntry();
  const audit={seq:entry.seq,entryHash:entry.entryHash};
  const version=data && typeof data==='object' ? (data as Record<string,unknown>).caseVersion : undefined;
  return error?{ok:false,error,audit}:{ok:true,data,audit,...(Value.Check(CaseVersionSchema,version)?{caseVersion:version as string}:{})};
 }
 private capabilityBinding(c:Command):CapabilityBinding|undefined {
  if(c.type==='decide'&&c.privacyDecision==='allow_expose') return {purpose:'allow_expose',caseId:c.caseId,sourceSha256:c.sourceSha256,caseVersion:c.caseVersion,to:c.to};
  if(c.type==='commit_rule'&&(c.force||c.stage==='enforced')) return {purpose:c.force?'force_commit':'enforce_rule',caseId:c.caseId,sourceSha256:c.sourceSha256,caseVersion:c.caseVersion,ruleId:c.ruleId,stage:c.stage};
 }
}
async function defaultScan(command:Command):Promise<unknown>{
 if(command.type!=='scan') throw new Error('Expected scan');
 const {runScan}=await import('./surfaces/cli.js');
 return runScan([command.sourcePath,...(command.args??[])],true);
}
async function defaultCompile(command:Command):Promise<unknown>{
 if(command.type!=='compile') throw new Error('Expected compile');
 const actual=createHash('sha256').update(fs.readFileSync(command.sourcePath)).digest('hex');
 if(actual!==command.sourceSha256) throw new ContractError('SOURCE_HASH_DRIFT','Source file changed');
 const {runCompile}=await import('./surfaces/cli.js');
 const extraArgs=[...(command.args??[])];
 if(command.allowPending!==true && !extraArgs.includes('--fail-on-pending')) extraArgs.push('--fail-on-pending');
 return runCompile([command.sourcePath,...extraArgs],true);
}
