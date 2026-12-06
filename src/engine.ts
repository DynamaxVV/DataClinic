import fs from 'node:fs';
import {inspect} from 'node:util';
import {createHash} from 'node:crypto';
import {Value} from 'typebox/value';
import {CommandSchema,CommandInputs,CommandDataSchemas,isJsonInput,CaseVersionSchema,AuditEntrySchema,ERROR_CODES,Principal,PRINCIPAL_ALLOWED_COMMANDS,ContractError,CapabilityAuthority,canonicalJson,type Command,type CommandName,type Envelope,type AuditEntry,type CapabilityBinding} from './contracts/index.js';
export type CommandHandler=(command:Command,principal:Principal)=>unknown|Promise<unknown>;
export interface EngineOptions {
 handlers?:Partial<Record<CommandName,CommandHandler>>;
 authority?:CapabilityAuthority;
 /** Append-only session chain; one engine owns a given path. No raw command/PII is logged. */
 auditPath?:string;
}
const ZERO='0'.repeat(64);
const hash=(v:unknown)=>createHash('sha256').update(canonicalJson(v)).digest('hex');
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
  if(options.auditPath&&fs.existsSync(options.auditPath)) {
   for(const line of fs.readFileSync(options.auditPath,'utf8').split('\n').filter(Boolean)){
    let entry:AuditEntry;
    try {entry=JSON.parse(line) as AuditEntry;}
    catch {throw new ContractError('CHAIN_BROKEN','Invalid JSON in engine audit chain');}
    if(!Value.Check(AuditEntrySchema,entry)) throw new ContractError('CHAIN_BROKEN','Invalid engine audit entry');
    const {entryHash,...body}=entry;
    if(entry.seq!==this.entries.length+1||entry.previousHash!==(this.entries.at(-1)?.entryHash??ZERO)||hash(body)!==entryHash) throw new ContractError('CHAIN_BROKEN','Invalid engine audit chain');
    this.entries.push(entry);
    if(entry.jti)this.authority.restoreConsumed([entry.jti]);
   }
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
    jti=this.authority.consume(command.capabilityToken,binding).jti;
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
  const body={seq:this.entries.length+1,previousHash:this.entries.at(-1)?.entryHash??ZERO,timestamp:new Date().toISOString(),principal:Value.Check(Principal,principal)?principal:'downstream-agent' as Principal,command:name,requestHash:safeRequestHash(input),ok:!error,...(error?{errorCode:error.code}:{}),...(jti?{jti}:{})};
  const entry:AuditEntry={...body,entryHash:hash(body)};
  if(this.options.auditPath) fs.appendFileSync(this.options.auditPath,JSON.stringify(entry)+'\n',{mode:0o600});
  this.entries.push(entry);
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
 return runCompile([command.sourcePath,...(command.args??[])],true);
}
