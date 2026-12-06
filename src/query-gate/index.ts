import {DuckDBInstance, type DuckDBConnection} from '@duckdb/node-api';
import {parseQuery,walk,reject} from './parse.js';
import {validateAst} from './allowlist.js';
import {lockQueryConnection,MAX_RESPONSE_BYTES,rowCap,withTimeout} from './cost.js';
import {checkMetricMix,resolveQuery,type QueryRequest,type SemanticConfig} from './semantic.js';
export * from './parse.js';
export * from './allowlist.js';
export * from './cost.js';
export * from './semantic.js';
export async function runQueryGate(
  conn:DuckDBConnection,
  request:QueryRequest,
  options:{semantic?:SemanticConfig;maxRows?:number;timeoutMs?:number;maxResponseBytes?:number}={},
) {
  let resolved=resolveQuery(request,options.semantic);
  if(resolved.sql.includes('\0')) reject('parse','SQL contains a NUL byte');
  const maxBytes=options.maxResponseBytes===undefined
    ? MAX_RESPONSE_BYTES
    : (!Number.isFinite(options.maxResponseBytes) || options.maxResponseBytes<1
      ? reject('cost','Response byte cap must be a positive finite number')
      : Math.min(MAX_RESPONSE_BYTES,Math.floor(options.maxResponseBytes)));
  return withTimeout(conn,async(check)=>{
    check();
    const settings=await conn.runAndReadAll("SELECT current_setting('enable_external_access'), current_setting('lock_configuration')");
    const [external,locked]=settings.getRowsJson()[0];
    if(!locked) await lockQueryConnection(conn,check);
    else if(external) reject('engine','Locked connection permits external access');
    if(typeof request==='object' && 'metric' in request && options.semantic) {
      const metricCfg=Object.hasOwn(options.semantic.metrics,request.metric)?options.semantic.metrics[request.metric]:undefined;
      if(metricCfg) {
        check();
        try {
          const desc=await conn.runAndReadAll('DESCRIBE clean_verified_view');
          const varcharColumns=new Set<string>();
          for(const row of desc.getRowObjectsJson() as Record<string,unknown>[]) {
            const colName=String(row.column_name??'').toLowerCase();
            const colType=String(row.column_type??'').toUpperCase();
            if(colType.includes('VARCHAR') || colType.includes('TEXT') || colType.includes('STRING')) {
              varcharColumns.add(colName);
            }
          }
          if(varcharColumns.has(metricCfg.column.toLowerCase())) {
            resolved=resolveQuery(request,options.semantic,{varcharColumns});
          }
        } catch {
          check();
        }
      }
    }
    const ast=await parseQuery(conn,resolved.sql,check);
    validateAst(ast);
    checkMetricMix(ast,options.semantic,resolved.values);
    const relations=new Set<string>();
    walk(ast,n=>{if(n.type==='BASE_TABLE') relations.add(String(n.table_name).toLowerCase());});
    const cap=rowCap(options.maxRows);
    // Native round-trip removes trailing semicolons/comments without a lexical parser.
    check();
    const canonical=await conn.runAndReadAll('SELECT json_deserialize_sql(json_serialize_sql($1))',[resolved.sql]);
    const sql=String(canonical.getRowsJson()[0][0]);
    check();
    const reader=await conn.runAndReadAll('SELECT * FROM ('+sql+') AS _gate_subq LIMIT '+(cap+1),resolved.values);
    const all=reader.getRowObjectsJson() as Record<string,unknown>[];
    const columns=reader.columnNames();
    const rows=all.slice(0,cap);
    const serializedBytes=Buffer.byteLength(JSON.stringify({columns,rows}),'utf8');
    if(serializedBytes>maxBytes) {
      reject('cost','Query response exceeds maximum serialized byte cap',{serializedBytes,maxBytes});
    }
    return {columns,rows,truncated:all.length>cap,provenance:resolved.provenance,relations:[...relations]};
  },options.timeoutMs);
}
/** Compatibility entry point now uses the same native parser, never lexical scanning. */
export async function validateGateMcpSql(sql:string):Promise<string> {
  const instance=await DuckDBInstance.create(':memory:');
  const conn=await instance.connect();
  try {
    await lockQueryConnection(conn);
    validateAst(await parseQuery(conn,sql));
    const canonical=await conn.runAndReadAll('SELECT json_deserialize_sql(json_serialize_sql($1))',[sql]);
    return String(canonical.getRowsJson()[0][0]).trim().replace(/;+\s*$/,'');
  }
  finally {conn.closeSync();instance.closeSync();}
}
