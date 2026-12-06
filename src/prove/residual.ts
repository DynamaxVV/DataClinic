import type { RepairOp, RiskTier } from '../contracts/repair.js';
import { DEFAULT_SENTINEL_TOKENS } from '../dsl.js';
import { canonicalJson } from '../contracts/case.js';
import { rowHash, type Row } from './control-totals.js';

export const CDC_TECHNICAL_COL_RE =
  /(?:^cdc_|^cd_(?:time|operation|batch|id)$|^sync_|^etl_|^binlog_|^_?op_type$|^is_deleted$|^del_flag$|^row_scn$|^数据入库时间$|^入库时间$|数据同步时间|源表数据同步|更新前数据|更新后数据|插入.*更新.*删除|自增序列号)/i;

export function isSentinel(
  value: unknown,
  extra: string[] = [],
  exclude: string[] = [],
): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  const excludedSet = new Set(exclude.map((s) => s.trim().toLowerCase()).filter(Boolean));
  if (excludedSet.has(lower)) return false;
  const allowZanwuPrefix = !excludedSet.has('暂无') && !excludedSet.has('暂无*');
  if (allowZanwuPrefix && trimmed.startsWith('暂无')) return true;
  return [...DEFAULT_SENTINEL_TOKENS, ...extra].some(
    (s) => s.trim().toLowerCase() === lower,
  );
}

/**
 * Compute the exact expected output of `strip_dot_zero`, matching `src/dsl.ts`:
 * only `.0`, `.00`, `.000` trailing suffixes are removed, and leading zeros (e.g. `"007.0"` -> `"007"`)
 * are strictly preserved (never stripped like `"007"` -> `"7"`).
 */
export function expectedStripDotZero(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined;
  const trimmed = String(value).trim();
  const match = trimmed.match(/^([+-]?\d+)\.0{1,3}$/);
  return match ? match[1] : undefined;
}

function isRedundantOrTechnicalCell(col: string, val: unknown): boolean {
  if (CDC_TECHNICAL_COL_RE.test(col)) return true;
  return (
    val === null ||
    (typeof val === 'string' && (val.trim() === '' || isSentinel(val)))
  );
}

export function computeResidual(op: RepairOp, before: Row[], after: Row[], quarantined: Row[]=[], original: Row[]=before): {residual:number;violations:string[];riskTier:RiskTier} {
  const violations:string[]=[];
  const fail=(s:string)=>violations.push(s);
  const equal=(a:unknown,b:unknown)=>canonicalJson(a)===canonicalJson(b);
  if(op.op==='DeduplicateExactRows') {
    const a=new Set(before.map(rowHash)), b=new Set(after.map(rowHash));
    for(const h of a) if(!b.has(h)) fail('Lost content hash '+h);
    for(const h of b) if(!a.has(h)) fail('Invented content hash '+h);
    for(let i=0;i<Math.abs(after.length-a.size);i++) fail('Removed count does not equal duplicate count');
    for(const row of quarantined) fail('Deduplication must not quarantine rows');
  } else if(op.op==='QuarantineRows') {
    const counts=new Map<string,number>();
    for(const r of before) { const h=canonicalJson(r);counts.set(h,(counts.get(h)??0)+1); }
    for(const r of [...after,...quarantined]) { const h=canonicalJson(r);counts.set(h,(counts.get(h)??0)-1); }
    for(const n of counts.values()) for(let i=0;i<Math.abs(n);i++) fail('Row partition or value changed');
  } else {
    if(op.op==='DropRedundantColumns') {
      if(!original.length) fail('No original row evidence for column deletion');
      for(const col of new Set(op.columns)) for(const row of original) if(!Object.hasOwn(row,col) || !isRedundantOrTechnicalCell(col, row[col])) fail('Original nonredundant column '+col);
    }
    const rows=new Map(after.map(r=>[r._row_id,r]));
    if(after.length!==before.length || rows.size!==after.length) fail('Row count/identity changed');
    for(const old of before) {
      const next=rows.get(old._row_id); if(!next) {fail('Missing row');continue;}
      for(const col of new Set([...Object.keys(old),...Object.keys(next)])) {
        if(op.op==='DropRedundantColumns' && op.columns.includes(col)) {
          if(col in next || !isRedundantOrTechnicalCell(col, old[col])) fail('Nonredundant or retained column '+col);
          continue;
        }
        if(!(col in old) || !(col in next)) {fail('Unexpected column '+col);continue;}
        if(equal(old[col],next[col])) continue;
        if(op.op==='NormalizeColumnFormat' && col===op.column) {
          const a=old[col],b=next[col];
          let valid = false;
          if (op.rule === 'strip_dot_zero') {
            const expected = expectedStripDotZero(a);
            valid = expected !== undefined && b === expected;
          } else if (op.rule === 'trim_whitespace') {
            if (typeof a === 'string') {
              const trimmed = a.trim();
              valid = trimmed === '' ? b === null : b === trimmed;
            }
          } else {
            valid = isSentinel(a, op.sentinelValues, op.excludeSentinels) && b === null;
          }
          if(!valid) fail('Normalization promise violated '+col);
        } else if(op.op==='MapDictionaryValue' && col===op.column) {
          if (old[col] === null) {
            fail('Value outside declared mapping');
          } else {
            const rawKey = String(old[col]);
            const trimmedKey = rawKey.trim();
            const hasExact = Object.hasOwn(op.mapping, rawKey);
            const hasTrimmed = Object.hasOwn(op.mapping, trimmedKey);
            const expected = hasExact ? op.mapping[rawKey] : hasTrimmed ? op.mapping[trimmedKey] : undefined;
            if ((!hasExact && !hasTrimmed) || next[col] !== expected) {
              fail('Value outside declared mapping');
            }
          }
        } else fail('Unrelated cell changed '+col);
      }
    }
  }
  const defaultSentinels=new Set(DEFAULT_SENTINEL_TOKENS.map(s=>s.trim().toLowerCase()));
  const customSentinel=op.op==='NormalizeColumnFormat' && op.rule==='sentinel_to_null' && (op.sentinelValues??[]).some(v=>!defaultSentinels.has(v.trim().toLowerCase()));
  return {residual:violations.length,violations,riskTier:op.op==='MapDictionaryValue'||customSentinel?'escalate':'auto'};
}
