import type { RepairOp, RiskTier } from '../contracts/repair.js';
import { DEFAULT_SENTINEL_TOKENS } from '../dsl.js';
import { canonicalJson } from '../contracts/case.js';
import { rowHash, type Row } from './control-totals.js';
export const isSentinel=(value: unknown, extra: string[]=[]): boolean => typeof value==='string' && [...DEFAULT_SENTINEL_TOKENS,...extra].some(s=>s.trim().toLowerCase()===value.trim().toLowerCase());
// Compare decimal values without IEEE-754 rounding (large identifiers may look numeric).
function decimal(value: unknown): string | undefined {
  if (value === null) return undefined;
  const match = String(value).trim().match(/^([+-]?)(\d+)(?:\.(\d*))?$/);
  if (!match) return undefined;
  const integer = match[2].replace(/^0+(?=\d)/, '');
  const fraction = (match[3] ?? '').replace(/0+$/, '');
  const sign = match[1] === '-' && (integer !== '0' || fraction) ? '-' : '';
  return sign + integer + (fraction ? '.' + fraction : '');
}
export function computeResidual(op: RepairOp, before: Row[], after: Row[], quarantined: Row[]=[]): {residual:number;violations:string[];riskTier:RiskTier} {
  const violations:string[]=[];
  const fail=(s:string)=>violations.push(s);
  const equal=(a:unknown,b:unknown)=>canonicalJson(a)===canonicalJson(b);
  if(op.op==='DeduplicateExactRows') {
    const a=new Set(before.map(rowHash)), b=new Set(after.map(rowHash));
    for(const h of a) if(!b.has(h)) fail('Lost content hash '+h);
    for(const h of b) if(!a.has(h)) fail('Invented content hash '+h);
    if(after.length!==a.size) fail('Removed count does not equal duplicate count');
  } else if(op.op==='QuarantineRows') {
    const counts=new Map<string,number>();
    for(const r of before) { const h=canonicalJson(r);counts.set(h,(counts.get(h)??0)+1); }
    for(const r of [...after,...quarantined]) { const h=canonicalJson(r);counts.set(h,(counts.get(h)??0)-1); }
    for(const n of counts.values()) for(let i=0;i<Math.abs(n);i++) fail('Row partition or value changed');
  } else {
    const rows=new Map(after.map(r=>[r._row_id,r]));
    if(after.length!==before.length || rows.size!==after.length) fail('Row count/identity changed');
    for(const old of before) {
      const next=rows.get(old._row_id); if(!next) {fail('Missing row');continue;}
      for(const col of new Set([...Object.keys(old),...Object.keys(next)])) {
        if(op.op==='DropRedundantColumns' && op.columns.includes(col)) {
          if(col in next || !(old[col]===null || String(old[col]).trim()==='' || isSentinel(old[col]))) fail('Nonredundant or retained column '+col);
          continue;
        }
        if(!(col in old) || !(col in next)) {fail('Unexpected column '+col);continue;}
        if(equal(old[col],next[col])) continue;
        if(op.op==='NormalizeColumnFormat' && col===op.column) {
          const a=old[col],b=next[col];
          const valid=op.rule==='strip_dot_zero'? decimal(a)!==undefined && decimal(a)===decimal(b)
            :op.rule==='trim_whitespace'? a!==null && b!==null && String(a).trim()===String(b).trim()
            :isSentinel(a,op.sentinelValues) && b===null;
          if(!valid) fail('Normalization promise violated '+col);
        } else if(!(op.op==='MapDictionaryValue' && col===op.column)) fail('Unrelated cell changed '+col);
      }
    }
  }
  return {residual:violations.length,violations,riskTier:op.op==='MapDictionaryValue'?'escalate':'auto'};
}
