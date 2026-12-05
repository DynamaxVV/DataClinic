import { DatabaseSync } from 'node:sqlite';
import { Value } from 'typebox/value';
import { RepairOpSchema, type RepairOp, type RiskTier } from '../contracts/repair.js';
import { ContractError } from '../contracts/envelope.js';
import { canonicalJson } from '../contracts/case.js';
import { quoteIdent } from '../csv-loader.js';
import { hash, readSnapshot, rowHash, type Row } from './control-totals.js';
import { computeResidual, isSentinel } from './residual.js';
export interface TrialResult { fingerprint:string; rowsChanged:number; changeRatio:number; residual:number; violations:string[]; riskTier:RiskTier; columns:string[]; cellDiffSamples:{rowId:string|number|null;column:string;before:unknown;after:unknown}[]; rows:Row[]; quarantined:Row[]; rollbackVerified:boolean }
/** All SQL supplied by a candidate runs in a query-only sandbox. Source is never attached writable. */
function select(db:DatabaseSync, sql:string): Row[] {
  if(!/^\s*(SELECT|WITH)\b/i.test(sql) || sql.includes(';')) throw new ContractError('SCHEMA_INVALID','Expected single read-only selector');
  db.exec('PRAGMA query_only=ON');
  try {return db.prepare(sql).all() as Row[];} finally {db.exec('PRAGMA query_only=OFF');}
}
export function trialCandidate(file:string, ops:RepairOp[], primaryKey='_row_id'): TrialResult {
  const snapshot=readSnapshot(file), db=new DatabaseSync(':memory:');
  const q=quoteIdent;
  try {
    db.exec(`CREATE TABLE dataset (${snapshot.columns.map(q).join(',')})`);
    const insert=db.prepare(`INSERT INTO dataset VALUES (${snapshot.columns.map(()=>'?').join(',')})`);
    for(const r of snapshot.rows) insert.run(...snapshot.columns.map(c=>r[c]));
    const get=()=>db.prepare('SELECT * FROM dataset ORDER BY _row_id').all() as Row[];
    const original=canonicalJson(get());
    db.exec('SAVEPOINT proof');
    let result:TrialResult;
    try {
      let residual=0, riskTier:RiskTier='auto'; const violations:string[]=[],quarantined:Row[]=[],columns=new Set<string>();
      for(const op of ops) {
        if(!Value.Check(RepairOpSchema,op)) throw new ContractError('SCHEMA_INVALID','Invalid repair operator');
        const before=get(), names=db.prepare('SELECT * FROM dataset').columns().map(c=>c.name);
        const touched='column' in op?[op.column]:'columns' in op?op.columns:[];
        for(const c of touched) {
          if(!names.includes(c) || c==='_row_id' || (c===primaryKey && op.op!=='DeduplicateExactRows')) throw new ContractError('SCHEMA_INVALID','Missing or protected column '+c);
          columns.add(c);
        }
        let partition:Row[]=[];
        if(op.op==='DropRedundantColumns') for(const c of op.columns) db.exec(`ALTER TABLE dataset DROP COLUMN ${q(c)}`);
        else if(op.op==='NormalizeColumnFormat' || op.op==='MapDictionaryValue') {
          const eligible=op.op==='MapDictionaryValue' && op.whereSql?new Set(select(db,`SELECT _row_id FROM dataset WHERE ${op.whereSql}`).map(r=>r._row_id)):null;
          const update=db.prepare(`UPDATE dataset SET ${q(op.column)}=? WHERE _row_id=?`);
          for(const r of before) {
            const v=r[op.column]; let next=v;
            if(op.op==='MapDictionaryValue') {if((!eligible || eligible.has(r._row_id)) && v!==null && Object.hasOwn(op.mapping,String(v))) next=op.mapping[String(v)];}
            else if(v!==null) {
              const s=String(v);
              if(op.rule==='trim_whitespace') next=s.trim();
              else if(op.rule==='sentinel_to_null' && isSentinel(v,op.sentinelValues)) next=null;
              else if(op.rule==='strip_dot_zero' && /^[+-]?\d+\.0+$/.test(s.trim())) next=s.trim().replace(/\.0+$/,'');
            }
            if(next!==v) update.run(next,r._row_id);
          }
        } else {
          let ids:Set<string|number|null>;
          if(op.op==='DeduplicateExactRows') {
            // columns is a required hint, never permission to collapse conflicting full rows.
            const seen=new Set<string>(); ids=new Set();
            for(const r of before) {const h=rowHash(r);if(seen.has(h)) ids.add(r._row_id);else seen.add(h);}
          } else {
            const selected=select(db,op.selector.sql);
            const key=selected.length && Object.hasOwn(selected[0],'_row_id')?'_row_id':primaryKey;
            if(selected.some(r=>!Object.hasOwn(r,key))) throw new ContractError('SCHEMA_INVALID','Selector must return row id or primary key');
            const keys=new Set(selected.map(r=>r[key])); ids=new Set(before.filter(r=>keys.has(r[key])).map(r=>r._row_id));
            partition=before.filter(r=>ids.has(r._row_id)); quarantined.push(...partition);
          }
          const remove=db.prepare('DELETE FROM dataset WHERE _row_id=?'); for(const id of ids) remove.run(id);
        }
        const proof=computeResidual(op,before,get(),partition); residual+=proof.residual;violations.push(...proof.violations);if(proof.riskTier==='escalate') riskTier='escalate';
      }
      const rows=get(), byId=new Map(rows.map(r=>[r._row_id,r])),diffs:TrialResult['cellDiffSamples']=[];
      let rowsChanged=0;
      for(const old of snapshot.rows) {const next=byId.get(old._row_id);if(!next || canonicalJson(old)!==canonicalJson(next)) rowsChanged++;
        if(next) for(const col of snapshot.columns) if(old[col]!==next[col] && diffs.length<20) diffs.push({rowId:old._row_id,column:col,before:old[col],after:next[col]??null});}
      result={fingerprint:hash({columns:db.prepare('SELECT * FROM dataset').columns().map(c=>c.name).filter(c=>c!=='_row_id').sort(),rows:rows.map(rowHash).sort(),quarantined:quarantined.map(rowHash).sort()}),rowsChanged,changeRatio:snapshot.rows.length?rowsChanged/snapshot.rows.length:0,residual,violations,riskTier,columns:[...columns],cellDiffSamples:diffs,rows,quarantined,rollbackVerified:false};
    } finally {db.exec('ROLLBACK TO proof; RELEASE proof');}
    result.rollbackVerified=canonicalJson(get())===original;
    if(!result.rollbackVerified) throw new ContractError('CONSERVATION_VIOLATED','Sandbox rollback changed snapshot');
    return result;
  } finally {db.close();}
}
