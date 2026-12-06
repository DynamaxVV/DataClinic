import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { ContractError } from '../contracts/envelope.js';
import { canonicalJson } from '../contracts/case.js';
export type Row = Record<string, string | number | null>;
export const hash = (value: unknown): string => createHash('sha256').update(canonicalJson(value)).digest('hex');
export const content = (row: Row): Row => Object.fromEntries(Object.entries(row).filter(([k])=>k!=='_row_id'));
export const rowHash = (row: Row): string => hash(content(row));
export interface Catalog { rowCount?: number; fields?: string[] }
const STRICT_DECIMAL_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

function parseStrictFiniteNumber(value: string | number | null | undefined): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || !STRICT_DECIMAL_RE.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

export function controlTotals(rows: Row[], primaryKey: string, columns: string[], catalog?: Catalog) {
  if(rows.some(r=>[primaryKey,...columns].some(c=>!Object.hasOwn(r,c) || r[c]===undefined))) throw new ContractError('SCHEMA_INVALID','Missing control-total column');
  for (const r of rows) {
    for (const c of [primaryKey, ...columns]) {
      const v = r[c];
      if (typeof v === 'number' && !Number.isFinite(v)) {
        throw new ContractError('SCHEMA_INVALID', 'Non-finite numeric value in control totals: ' + c);
      }
    }
  }
  const nonNullCount: Record<string,number>={}, numericSums: Record<string,number>={}, groupCounts: Record<string,Record<string,number>>={};
  for(const col of columns) {
    const values=rows.map(r=>r[col]).filter(v=>v!==null && v!==undefined);
    nonNullCount[col]=values.length;
    if(values.length) {
      let allNumeric = true;
      let sum = 0;
      for (const v of values) {
        const parsed = parseStrictFiniteNumber(v);
        if (parsed === null) {
          allNumeric = false;
          break;
        }
        sum += parsed;
        if (!Number.isFinite(sum)) throw new ContractError('SCHEMA_INVALID', 'Numeric sum overflow: ' + col);
      }
      if (allNumeric) numericSums[col] = sum;
    }
    const groups=new Map<string,number>();
    for(const row of rows) { const key=canonicalJson(row[col]); groups.set(key,(groups.get(key)??0)+1); }
    if(groups.size<=20) groupCounts[col]=Object.fromEntries(groups);
  }
  return {rowCount:rows.length,primaryKeySet:[...new Set(rows.map(r=>canonicalJson(r[primaryKey])))].sort(),nonNullCount,numericSums,rowContentHashSet:[...new Set(rows.map(rowHash))].sort(),groupCounts,
    ...(catalog?{catalog, catalogMismatch:{rowCount:catalog.rowCount!==undefined && catalog.rowCount!==rows.length,fields:catalog.fields?.filter(c=>!columns.includes(c))??[],extraFields:catalog.fields?columns.filter(c=>!catalog.fields!.includes(c)):[]}}:{})};
}
export function readSnapshot(file: string): {rows: Row[]; columns: string[]; columnTypes: Record<string, string>} {
  const db=new DatabaseSync(file,{readOnly:true});
  try {
    const tableInfo = db.prepare('PRAGMA table_info(dataset)').all() as Array<{ name?: unknown; type?: unknown }>;
    const columnTypes: Record<string, string> = {};
    for (const info of tableInfo) {
      if (typeof info.name === 'string') {
        columnTypes[info.name] = typeof info.type === 'string' ? info.type.trim().toUpperCase() : '';
      }
    }
    const stmt=db.prepare('SELECT * FROM dataset ORDER BY _row_id');
    return {rows:stmt.all() as Row[],columns:stmt.columns().map(c=>c.name),columnTypes};
  } finally {db.close();}
}
export function extractControlTotals(file: string, primaryKey='_row_id', catalog?: Catalog) {
  const {rows,columns}=readSnapshot(file); if(!columns.includes(primaryKey)) throw new ContractError('SCHEMA_INVALID','Missing primary key');return controlTotals(rows,primaryKey,columns.filter(c=>c!=='_row_id'),catalog);
}
