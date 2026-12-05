import { ContractError } from '../contracts/envelope.js';
import type { RiskTier } from '../contracts/repair.js';
import { restrictCandidate, type Playbook } from './playbook.js';
export interface Candidate {id:string;residual:number;fingerprint:string;rowsChanged:number;changeRatio:number;riskTier:RiskTier;columns:string[]}
export function selectAndDecide<T extends Candidate>(candidates:T[],playbook:Playbook={restrictions:[]}) {
  if(!candidates.length || candidates.some(c=>![c.residual,c.rowsChanged,c.changeRatio].every(n=>Number.isFinite(n)&&n>=0) || typeof c.id!=='string' || !c.id.trim() || !Array.isArray(c.columns) || c.columns.some(col=>typeof col!=='string') || c.changeRatio>1 || !c.fingerprint || !['auto','escalate'].includes(c.riskTier))) throw new ContractError('SCHEMA_INVALID','Invalid proof candidates');
  const sorted=[...candidates].sort((a,b)=>a.residual-b.residual || a.rowsChanged-b.rowsChanged || (a.id<b.id?-1:a.id>b.id?1:0));
  const selected=sorted[0],ties=sorted.filter(c=>c.residual===selected.residual),ambiguous_tie=new Set(ties.map(c=>c.fingerprint)).size>1;
  const restriction=restrictCandidate(selected,playbook),reasons=[...restriction.reasons.map(r=>r.code)];
  if(ambiguous_tie) reasons.push('AMBIGUOUS_TIE');
  if(selected.riskTier==='escalate') reasons.push('RISK_REQUIRES_HUMAN');
  if(selected.residual>0) reasons.push('CONSERVATION_VIOLATED');
  return {selected,ambiguous_tie,tiedCandidates:ambiguous_tie?ties:[],reasons:[...new Set(reasons)],restrictionReasons:restriction.reasons,riskTier:restriction.riskTier,status:restriction.riskTier==='auto' && selected.residual===0 && !ambiguous_tie?'AUTO_APPROVED' as const:'AWAITING_HUMAN' as const};
}
