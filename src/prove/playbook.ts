import fs from 'node:fs';
import {isJsonInput} from '../contracts/case.js';
import { ContractError } from '../contracts/envelope.js';
import type { RiskTier } from '../contracts/repair.js';
export interface Restriction { never_autofix?:{column:string}; escalate_if_rows_changed_over?:number; escalate_if_ratio_over?:number; reason?:string }
export interface Playbook {restrictions:Restriction[]}
const invalid=()=>new ContractError('SCHEMA_INVALID','Unsupported playbook: restrictions can only escalate');
function stripComment(line:string):string {
  let quote='';
  for(let i=0;i<line.length;i++) {
    const c=line[i];
    if(quote) {if(c==='\\' && quote==='"') i++;else if(c===quote) {if(quote==="'" && line[i+1]==="'") i++;else quote='';}}
    else if(c==='"'||c==="'") quote=c;
    else if(c==='#') return line.slice(0,i);
  }
  return line;
}
export function parsePlaybook(text:string):Playbook {
  let data:unknown;
  text=text.trim();
  if(text.startsWith('{')) {try {data=JSON.parse(text);} catch {throw invalid();}}
  else {
    const restrictions:Restriction[]=[]; let current:Record<string,unknown>|undefined, header=false, closed=false;
    for(const raw of text.split(/\r?\n/)) {
      const line=stripComment(raw).trim();
      if(!line.trim() || line.trim().startsWith('#')) continue;
      if(closed) throw invalid();
      if(/^restrictions:\s*\[\s*\]$/.test(line)) {if(header) throw invalid();header=true;closed=true;continue;}
      if(line==='restrictions:') {if(header) throw invalid();header=true;continue;}
      const m=line.match(/^(-\s+)?(never_autofix|escalate_if_rows_changed_over|escalate_if_ratio_over|reason):\s*(.+)$/);
      if(!header || !m || !m[3].trim()) throw invalid();
      if(m[1]) {current={};restrictions.push(current);} if(!current || Object.hasOwn(current,m[2])) throw invalid();
      const scalar=(s:string)=>s.replace(/^(['"])(.*)\1$/,'$2');
      if(m[2]==='never_autofix') {const col=m[3].match(/^\{\s*column:\s*(.+?)\s*\}$/);if(!col) throw invalid();current[m[2]]={column:scalar(col[1])};}
      else current[m[2]]=m[2]==='reason'?scalar(m[3]):Number(m[3]);
    }
    if(!header) throw invalid();data={restrictions};
  }
  if(!data || typeof data!=='object' || Object.keys(data).some(k=>k!=='restrictions') || !Array.isArray((data as Playbook).restrictions)) throw invalid();
  for(const r of (data as Playbook).restrictions) {
    if(!r || typeof r!=='object' || Array.isArray(r) || Object.getPrototypeOf(r)!==Object.prototype || !['never_autofix','escalate_if_rows_changed_over','escalate_if_ratio_over'].some(k=>Object.hasOwn(r,k)) || Object.keys(r).some(k=>!['never_autofix','escalate_if_rows_changed_over','escalate_if_ratio_over','reason'].includes(k))) throw invalid();
    if(r.escalate_if_ratio_over!==undefined && r.escalate_if_ratio_over>1) throw invalid();
    if(r.reason!==undefined && typeof r.reason!=='string') throw invalid();
    if(r.never_autofix!==undefined && (!r.never_autofix || typeof r.never_autofix.column!=='string' || !r.never_autofix.column.trim() || Object.keys(r.never_autofix).length!==1)) throw invalid();
    for(const k of ['escalate_if_rows_changed_over','escalate_if_ratio_over'] as const) if(r[k]!==undefined && (typeof r[k]!=='number' || !Number.isFinite(r[k]) || r[k]!<0)) throw invalid();
  }
  return data as Playbook;
}
export const loadPlaybook=(file:string):Playbook=>parsePlaybook(fs.readFileSync(file,'utf8'));
export function restrictCandidate(candidate:{riskTier:RiskTier;columns:string[];rowsChanged:number;changeRatio:number}, playbook:Playbook) {
  // Validate programmatic callers too; no permissive bypass through an unparsed object.
  if(!isJsonInput(playbook)) throw invalid();
  const validated=parsePlaybook(JSON.stringify(playbook));
  const matches=validated.restrictions.filter(r=>(r.never_autofix && candidate.columns.includes(r.never_autofix.column)) || (r.escalate_if_rows_changed_over!==undefined && candidate.rowsChanged>r.escalate_if_rows_changed_over) || (r.escalate_if_ratio_over!==undefined && candidate.changeRatio>r.escalate_if_ratio_over));
  return {riskTier:matches.length?'escalate' as const:candidate.riskTier,reasons:matches.map(r=>({code:'RESTRICTED_BY_PLAYBOOK',reason:r.reason??'Local restriction'}))};
}
