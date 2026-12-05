import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Value } from 'typebox/value';
import { ALLOWED_TRANSITIONS, CaseSchema, Sha256Schema, caseVersion, isJsonInput, type Case, type CaseStatus } from '../contracts/case.js';
import { ContractError } from '../contracts/envelope.js';
import { transitionCase, type TransitionInput } from './state-machine.js';
export interface CaseAudit { caseId:string; from?:CaseStatus; to:CaseStatus; resultingStatus?:CaseStatus; ok:boolean; code?:string; caseVersion?:string }
function validate(cases: unknown): asserts cases is Case[] {
  if (!isJsonInput(cases) || !Array.isArray(cases) || !cases.every(c=>Value.Check(CaseSchema,c)) || new Set(cases.map(c=>c.caseId)).size !== cases.length)
    throw new ContractError('SCHEMA_INVALID','Invalid or duplicate cases in manifest');
}
function unlink(file:string) { try {fs.unlinkSync(file);} catch(e) {if((e as NodeJS.ErrnoException).code!=='ENOENT') throw e;} }
function withLock<T>(file:string,run:()=>T):T {
  fs.mkdirSync(path.dirname(file),{recursive:true});
  const lock=file+'.lock'; let fd:number;
  try {fd=fs.openSync(lock,'wx',0o600);} catch(e) {if((e as NodeJS.ErrnoException).code==='EEXIST') throw new ContractError('STALE_CASE_VERSION','Manifest busy; reload and retry');throw e;}
  try {fs.writeFileSync(fd,JSON.stringify({pid:process.pid,createdAt:new Date().toISOString()}));fs.fsyncSync(fd);return run();}
  finally {try {fs.closeSync(fd);} finally {unlink(lock);}}
}
/** Private: every caller holds the manifest lock, including initial manifest replacement. */
function writeLocked(file:string,cases:readonly Case[]) {
  validate(cases);const temp=`${file}.${randomUUID()}.tmp`;let fd:number|undefined;
  try {fd=fs.openSync(temp,'wx',0o600);fs.writeFileSync(fd,JSON.stringify(cases,null,2)+'\n');fs.fsyncSync(fd);fs.closeSync(fd);fd=undefined;fs.renameSync(temp,file);}
  finally {try {if(fd!==undefined) fs.closeSync(fd);} finally {unlink(temp);}}
}
export function writeManifest(file:string,cases:readonly Case[]):void {validate(cases);withLock(file,()=>writeLocked(file,cases));}
export class CaseStore {
  constructor(readonly file:string,private audit:(entry:CaseAudit)=>void=()=>{}) {}
  read():Case[] {
    let cases:unknown;
    try {cases=JSON.parse(fs.readFileSync(this.file,'utf8'));} catch(e) {if(e instanceof SyntaxError) throw new ContractError('SCHEMA_INVALID','Malformed manifest JSON');throw e;}
    validate(cases);return cases;
  }
  getCaseEvidence(caseId:string) {const c=this.read().find(c=>c.caseId===caseId);if(!c) throw new ContractError('SCHEMA_INVALID','Unknown case');return {case:c,evidence:c.evidence??[],caseVersion:caseVersion(c)};}
  transition(caseId:string,to:CaseStatus,input:TransitionInput):Case {
    let current:Case|undefined,from:CaseStatus|undefined,audited=false;
    const record=(ok:boolean,e?:unknown)=>{audited=true;this.audit({caseId,from,to,resultingStatus:current?.status,ok,code:e instanceof ContractError?e.code:undefined,caseVersion:current?caseVersion(current):undefined});};
    try {
      return withLock(this.file,()=>{
        const cases=this.read();current=cases.find(c=>c.caseId===caseId);from=current?.status;
        if(!current) throw new ContractError('SCHEMA_INVALID','Unknown case');
        if(!Value.Check(Sha256Schema,input.actualSourceSha256) || !Value.Check(Sha256Schema,input.expectedSourceSha256)) throw new ContractError('SCHEMA_INVALID','Invalid source hash');
        if(input.actualSourceSha256!==current.sourceSha256) {
          const sameSource=cases.filter(c=>c.sourceSha256===current!.sourceSha256 && ALLOWED_TRANSITIONS[c.status].length);
          if(sameSource.length) {
            for(const c of sameSource) {
              try {transitionCase(c,'STALE',{...input,expectedSourceSha256:c.sourceSha256,expectedCaseVersion:caseVersion(c)});} catch(e) {if(!(e instanceof ContractError && e.code==='SOURCE_HASH_DRIFT')) throw e;}
            }
            const error=new ContractError('SOURCE_HASH_DRIFT','Source changed; all nonterminal cases require rescan');
            record(false,error);writeLocked(this.file,cases);throw error;
          }
        }
        transitionCase(current,to,input);record(true);writeLocked(this.file,cases);return current;
      });
    } catch(e) {if(!audited) record(false,e);throw e;}
  }
}
