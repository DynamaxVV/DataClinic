import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Value } from 'typebox/value';
import { CaseSchema, caseVersion, type Case, type CaseStatus } from '../contracts/case.js';
import { ContractError } from '../contracts/envelope.js';
import { transitionCase, type TransitionInput } from './state-machine.js';
export interface CaseAudit { caseId: string; from: CaseStatus; to: CaseStatus; ok: boolean; code?: string; caseVersion: string }
function validate(cases: unknown): asserts cases is Case[] {
  if (!Array.isArray(cases) || !cases.every(c=>Value.Check(CaseSchema,c)) || new Set(cases.map(c=>c.caseId)).size !== cases.length)
    throw new ContractError('SCHEMA_INVALID','Invalid or duplicate cases in manifest');
}
export function writeManifest(file: string, cases: readonly Case[]): void {
  validate(cases); fs.mkdirSync(path.dirname(file), {recursive:true});
  const temp = `${file}.${randomUUID()}.tmp`;
  try { fs.writeFileSync(temp, JSON.stringify(cases,null,2)+'\n', {flag:'wx',mode:0o600}); fs.renameSync(temp,file); }
  finally { if(fs.existsSync(temp)) fs.unlinkSync(temp); }
}
export class CaseStore {
  constructor(readonly file: string, private audit: (entry: CaseAudit)=>void = ()=>{}) {}
  read(): Case[] { const cases: unknown = JSON.parse(fs.readFileSync(this.file,'utf8')); validate(cases); return cases; }
  getCaseEvidence(caseId: string) { const c=this.read().find(c=>c.caseId===caseId); if(!c) throw new ContractError('SCHEMA_INVALID','Unknown case'); return {case:c,evidence:c.evidence??[],caseVersion:caseVersion(c)}; }
  transition(caseId: string, to: CaseStatus, input: TransitionInput): Case {
    // Exclusive creation serializes read/check/rename across processes. No stale lock stealing.
    const lock=`${this.file}.lock`;
    let fd: number;
    try { fd=fs.openSync(lock,'wx',0o600); } catch(e) { if((e as NodeJS.ErrnoException).code==='EEXIST') throw new ContractError('STALE_CASE_VERSION','Manifest busy; reload and retry'); throw e; }
    try {
      const cases=this.read(), current=cases.find(c=>c.caseId===caseId);
      if(!current) throw new ContractError('SCHEMA_INVALID','Unknown case');
      const from=current.status;
      try { transitionCase(current,to,input); }
      catch(e) {
        this.audit({caseId,from,to:current.status,ok:false,code:e instanceof ContractError?e.code:undefined,caseVersion:caseVersion(current)});
        if(e instanceof ContractError && e.code==='SOURCE_HASH_DRIFT') writeManifest(this.file,cases);
        throw e;
      }
      this.audit({caseId,from,to,ok:true,caseVersion:caseVersion(current)});
      writeManifest(this.file,cases); return current;
    } finally { fs.closeSync(fd); fs.unlinkSync(lock); }
  }
}
