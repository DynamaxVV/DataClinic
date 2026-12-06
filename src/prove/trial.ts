import { DatabaseSync } from 'node:sqlite';
import { Value } from 'typebox/value';
import { RepairOpSchema, type RepairOp, type RiskTier } from '../contracts/repair.js';
import { ContractError } from '../contracts/envelope.js';
import { canonicalJson } from '../contracts/case.js';
import { quoteIdent } from '../csv-loader.js';
import { normalizeDictionaryMapping, trimSqlSpaces, validateSafeWhereSql } from '../dsl.js';
import { hash, readSnapshot, rowHash, extractControlTotals, controlTotals, type Row } from './control-totals.js';
import { computeResidual, expectedStripDotZero, isSentinel } from './residual.js';
export interface TrialResult { fingerprint:string; rowsChanged:number; changeRatio:number; residual:number; violations:string[]; riskTier:RiskTier; columns:string[]; cellDiffSamples:{rowId:string|number|null;column:string;before:unknown;after:unknown}[]; rows:Row[]; quarantined:Row[]; rollbackVerified:boolean }
/** All SQL supplied by a candidate runs in a query-only sandbox. Source is never attached writable. */
// Strip comments and literals before checking statement separators; semicolons in values are data.
function singleSelect(sql:string):boolean {
  let code='',quote='',block=false,line=false;
  for(let i=0;i<sql.length;i++) {
    const c=sql[i],n=sql[i+1];
    if(line) {if(c==='\n') line=false;continue;}
    if(block) {if(c==='*' && n==='/') {block=false;i++;}continue;}
    if(quote) {if(c===quote) {if(n===quote) i++;else quote='';}continue;}
    if(c==='-'&&n==='-') {line=true;i++;continue;}
    if(c==='/'&&n==='*') {block=true;i++;continue;}
    if(c==="'"||c==='"'||c==='`'||c==='[') {quote=c==='['?']':c;code+=' literal ';continue;}
    code+=c;
  }
  return !quote && !block && /^\s*(SELECT|WITH)\b/i.test(code) && !code.replace(/;\s*$/,'').includes(';');
}
function extractReferencedColumnsFromSql(sql: string, knownColumns: readonly string[]): string[] {
  const knownSet = new Set(knownColumns.filter((c) => c !== '_row_id'));
  if (knownSet.size === 0) return [];
  const canonicalByLower = new Map<string, string>();
  for (const col of knownSet) {
    const key = col.toLowerCase();
    if (!canonicalByLower.has(key)) canonicalByLower.set(key, col);
  }
  const resolveCanonical = (ident: string): string | undefined =>
    knownSet.has(ident) ? ident : canonicalByLower.get(ident.toLowerCase());

  const referenced = new Set<string>();
  let i = 0;
  while (i < sql.length) {
    const c = sql[i];
    const n = sql[i + 1];
    if (c === '-' && n === '-') {
      i += 2;
      while (i < sql.length && sql[i] !== '\n') i += 1;
      continue;
    }
    if (c === '/' && n === '*') {
      i += 2;
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    if (c === "'") {
      i += 1;
      while (i < sql.length) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") { i += 2; continue; }
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (c === '"' || c === '`' || c === '[') {
      const end = c === '[' ? ']' : c;
      i += 1;
      let ident = '';
      while (i < sql.length) {
        if (sql[i] === end) {
          if (end !== ']' && sql[i + 1] === end) { ident += end; i += 2; continue; }
          i += 1;
          break;
        }
        ident += sql[i];
        i += 1;
      }
      const matched = resolveCanonical(ident);
      if (matched) referenced.add(matched);
      continue;
    }
    if (/[\p{L}_]/u.test(c)) {
      const m = /^[\p{L}\p{N}_]+/u.exec(sql.slice(i));
      const ident = m ? m[0] : c;
      const matched = resolveCanonical(ident);
      if (matched) referenced.add(matched);
      i += ident.length;
      continue;
    }
    i += 1;
  }
  return [...referenced];
}
function orderOpsForTrial(ops: readonly RepairOp[]): RepairOp[] {
  // Always execute QuarantineRows -> DeduplicateExactRows -> column transforms to match
  // `previewRepairOpsWithSavepoint` (`src/dsl.ts`) and `compileVerifiedDuckDbGate`
  // (`src/gate/duckdb-compiler.ts`): Quarantine always wins on rows matching both, and dedup
  // always compares untouched raw rows before column normalizations or column drops.
  const quarantineOps: RepairOp[] = [];
  const dedupOps: RepairOp[] = [];
  const columnTransformOps: RepairOp[] = [];
  for (const op of ops) {
    if (op.op === 'QuarantineRows') {
      quarantineOps.push(op);
    } else if (op.op === 'DeduplicateExactRows') {
      dedupOps.push(op);
    } else {
      columnTransformOps.push(op);
    }
  }
  return [...quarantineOps, ...dedupOps, ...columnTransformOps];
}
function select(db:DatabaseSync,sql:string,primaryKey:string): {rows:Row[];key:string} {
  if(!singleSelect(sql)) throw new ContractError('SCHEMA_INVALID','Expected single read-only selector');
  const prevQueryOnly = Number(
    (db.prepare('PRAGMA query_only').get() as { query_only?: unknown } | undefined)?.query_only ?? 0,
  );
  db.exec('PRAGMA query_only=ON');
  try {
    const stmt=db.prepare(sql),columns=stmt.columns().map(c=>c.name);
    const key=columns.includes('_row_id')?'_row_id':primaryKey;
    if(!columns.includes(key)) throw new ContractError('SCHEMA_INVALID','Selector must return row id or primary key');
    return {rows:stmt.all() as Row[],key};
  } catch(e) {if(e instanceof ContractError) throw e;throw new ContractError('SCHEMA_INVALID','Invalid SQLite selector');}
  finally {if (!prevQueryOnly) db.exec('PRAGMA query_only=OFF');}
}
export function trialCandidate(file:string, ops:RepairOp[], primaryKey='_row_id'): TrialResult {
  const snapshot=readSnapshot(file), totals=extractControlTotals(file,primaryKey);
  if(!snapshot.columns.includes(primaryKey) || canonicalJson(totals)!==canonicalJson(controlTotals(snapshot.rows,primaryKey,snapshot.columns.filter(c=>c!=='_row_id')))) throw new ContractError('CONSERVATION_VIOLATED','Snapshot controls changed');
  for (const op of ops) {
    if (!Value.Check(RepairOpSchema, op)) throw new ContractError('SCHEMA_INVALID', 'Invalid repair operator');
  }
  const orderedOps = orderOpsForTrial(ops);
  const rawById=new Map(snapshot.rows.map(r=>[r._row_id,r])),removed=new Set<Row['_row_id']>();
  const db=new DatabaseSync(':memory:');
  const rawDb=new DatabaseSync(file,{readOnly:true});
  const q=quoteIdent;
  try {
    rawDb.exec('PRAGMA query_only=ON');
    const colDefs = snapshot.columns.map((c) => {
      if (c === '_row_id') return `${q(c)} INTEGER PRIMARY KEY`;
      const declaredType = snapshot.columnTypes[c] ?? '';
      const hasNativeNumeric = declaredType === '' && snapshot.rows.some((r) => typeof r[c] === 'number');
      if (hasNativeNumeric) return q(c);
      return `${q(c)} TEXT`;
    });
    db.exec(`CREATE TABLE dataset (${colDefs.join(',')})`);
    const insert=db.prepare(`INSERT INTO dataset VALUES (${snapshot.columns.map(()=>'?').join(',')})`);
    for(const r of snapshot.rows) insert.run(...snapshot.columns.map(c=>r[c]));
    const get=()=>db.prepare('SELECT * FROM dataset ORDER BY _row_id').all() as Row[];
    const original=canonicalJson(get());
    db.exec('SAVEPOINT proof');
    let result:TrialResult;
    try {
      let residual=0, riskTier:RiskTier='auto'; const violations:string[]=[],quarantined:Row[]=[],columns=new Set<string>();
      for(const op of orderedOps) {
        const before=get(), names=db.prepare('SELECT * FROM dataset').columns().map(c=>c.name);
        const touched='column' in op?[op.column]:'columns' in op?op.columns:[];
        for(const c of touched) {
          if(!names.includes(c) || c==='_row_id' || (c===primaryKey && op.op!=='DeduplicateExactRows')) throw new ContractError('SCHEMA_INVALID','Missing or protected column '+c);
          columns.add(c);
        }
        let partition:Row[]=[];
        if(op.op==='DropRedundantColumns') for(const c of new Set(op.columns)) db.exec(`ALTER TABLE dataset DROP COLUMN ${q(c)}`);
        else if(op.op==='NormalizeColumnFormat' || op.op==='MapDictionaryValue') {
          let normalizedMapping: Map<string, string | null> | undefined;
          if (op.op === 'MapDictionaryValue') {
            const mapCheck = normalizeDictionaryMapping(op.mapping);
            if (!mapCheck.ok) {
              throw new ContractError('SCHEMA_INVALID', mapCheck.reason);
            }
            normalizedMapping = mapCheck.normalized;
            if (op.whereSql) {
              const whereCheck = validateSafeWhereSql(op.whereSql, new Set(names));
              if (!whereCheck.ok) {
                throw new ContractError('SCHEMA_INVALID', whereCheck.reason);
              }
            }
          }
          const eligible=op.op==='MapDictionaryValue' && op.whereSql?new Set(select(db,`SELECT _row_id FROM dataset WHERE (${op.whereSql})`,primaryKey).rows.map(r=>r._row_id)):null;
          const update=db.prepare(`UPDATE dataset SET ${q(op.column)}=? WHERE _row_id=?`);
          for(const r of before) {
            const v=r[op.column]; let next=v;
            if(op.op==='MapDictionaryValue') {
              if((!eligible || eligible.has(r._row_id)) && v!==null) {
                const trimmedKey = trimSqlSpaces(String(v));
                if (normalizedMapping!.has(trimmedKey)) next = normalizedMapping!.get(trimmedKey)!;
              }
            }
            else if(v!==null) {
              if(op.rule==='trim_whitespace' && typeof v==='string') {
                const trimmed = v.trim();
                next = trimmed === '' ? null : trimmed;
              }
              else if(op.rule==='sentinel_to_null' && isSentinel(v,op.sentinelValues,op.excludeSentinels)) next=null;
              else if(op.rule==='strip_dot_zero') {
                const stripped = expectedStripDotZero(v);
                if (stripped !== undefined) next = stripped;
              }
            }
            if(next!==v) update.run(next,r._row_id);
          }
        } else {
          let ids:Set<string|number|null>;
          if(op.op==='DeduplicateExactRows') {
            // columns is a required hint, never permission to collapse conflicting full rows.
            for(const c of names) if(c!=='_row_id') columns.add(c);
            const seen=new Set<string>(); ids=new Set();
            for(const r of before) {const h=rowHash(r);if(seen.has(h)) {ids.add(r._row_id);removed.add(r._row_id);}else seen.add(h);}
          } else {
            for (const refCol of extractReferencedColumnsFromSql(op.selector.sql, snapshot.columns)) {
              columns.add(refCol);
            }
            // Evaluate QuarantineRows selectors against the untouched raw snapshot (read-only) so
            // earlier column drops or normalizations never break selector execution.
            const selected=select(rawDb,op.selector.sql,primaryKey),key=selected.key;
            // Strict JS identity deliberately does not coerce text keys to numeric keys.
            const keys=new Set(selected.rows.map(r=>r[key])); ids=new Set(before.filter(r=>keys.has(r[key])).map(r=>r._row_id));
            partition=before.filter(r=>ids.has(r._row_id));
            quarantined.push(...partition.map(r=>({...rawById.get(r._row_id)!})));
          }
          const remove=db.prepare('DELETE FROM dataset WHERE _row_id=?'); for(const id of ids) remove.run(id);
        }
        const proof=computeResidual(op,before,get(),partition,snapshot.rows); residual+=proof.residual;violations.push(...proof.violations);if(proof.riskTier==='escalate') riskTier='escalate';
      }
      const rows=get(), byId=new Map(rows.map(r=>[r._row_id,r])),diffs:TrialResult['cellDiffSamples']=[];
      const fail=(message:string)=>{residual++;violations.push(message);};
      const partitionIds=[...rows,...quarantined].map(r=>r._row_id).concat([...removed]);
      if(partitionIds.length!==totals.rowCount || new Set(partitionIds).size!==totals.rowCount || partitionIds.some(id=>!rawById.has(id))) fail('End-to-end row partition violated');
      for(const r of quarantined) if(canonicalJson(r)!==canonicalJson(rawById.get(r._row_id))) fail('Quarantine differs from original snapshot');
      const declared=new Set(orderedOps.flatMap(op=>'column' in op?[op.column]:op.op==='DropRedundantColumns'?op.columns:[]));
      for(const r of rows) {
        const original=rawById.get(r._row_id);
        if(!original) {fail('Invented row');continue;}
        for(const col of snapshot.columns) if(!declared.has(col) && (!(col in r) || r[col]!==original[col])) fail('Undeclared column changed: '+col);
      }
      let rowsChanged=0;
      for(const old of snapshot.rows) {const next=byId.get(old._row_id);if(!next || canonicalJson(old)!==canonicalJson(next)) rowsChanged++;
        if(next) for(const col of snapshot.columns) if(col in next && old[col]!==next[col] && diffs.length<20) diffs.push({rowId:old._row_id,column:col,before:old[col],after:next[col]??null});}
      result={fingerprint:hash({columns:db.prepare('SELECT * FROM dataset').columns().map(c=>c.name).filter(c=>c!=='_row_id').sort(),rows:rows.map(rowHash).sort(),quarantined:quarantined.map(rowHash).sort()}),rowsChanged,changeRatio:snapshot.rows.length?rowsChanged/snapshot.rows.length:0,residual,violations,riskTier,columns:[...columns],cellDiffSamples:diffs,rows,quarantined,rollbackVerified:false};
    } finally {db.exec('ROLLBACK TO proof; RELEASE proof');}
    result.rollbackVerified=canonicalJson(get())===original;
    if(!result.rollbackVerified) throw new ContractError('CONSERVATION_VIOLATED','Sandbox rollback changed snapshot');
    return result;
  } catch(e) {if(e instanceof ContractError) throw e;throw new ContractError('SCHEMA_INVALID',e instanceof Error?e.message:'Invalid trial');} finally {rawDb.close();db.close();}
}
