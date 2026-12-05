import type {DuckDBConnection} from '@duckdb/node-api';
import {ContractError} from '../contracts/index.js';
export type Ast = Record<string, any>;
export function reject(stage:string, reason:string, detail:unknown={}):never {
  throw new ContractError('QUERY_REJECTED', reason, {stage, reason, detail});
}
export function walk(value:unknown, visit:(node:Ast)=>void):void {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) { for (const child of value) walk(child,visit); return; }
  visit(value as Ast);
  for (const child of Object.values(value)) walk(child,visit);
}
export async function parseQuery(conn:DuckDBConnection, sql:string,check:()=>void=()=>{}):Promise<Ast> {
  if(sql.includes('\0')) reject('parse','SQL contains a NUL byte');
  if (sql.length > 100_000) reject('parse','SQL exceeds 100000 characters');
  try {
    check();
    const statements=await conn.extractStatements(sql);
    if (statements.count!==1) reject('statements','Exactly one SELECT statement is required',{count:statements.count});
    // Binding is essential: SQL text must never become executable serializer SQL.
    check();
    const result=await conn.runAndReadAll('SELECT json_serialize_sql($1)',[sql]);
    const parsed=JSON.parse(String(result.getRowsJson()[0][0]));
    if (parsed.error || parsed.statements?.length!==1) reject('parse','Only serializable SELECT statements are permitted',parsed.error_message);
    if(!parsed.statements[0]?.node || typeof parsed.statements[0].node.type!=='string') reject('parse','Missing SELECT AST node');
    return parsed.statements[0].node;
  } catch(error) {
    if(error instanceof ContractError) throw error;
    reject('parse','Invalid SELECT query',String(error));
  }
}
