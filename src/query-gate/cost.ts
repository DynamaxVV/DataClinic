import type {DuckDBConnection} from '@duckdb/node-api';
import {ContractError} from '../contracts/index.js';
import {reject} from './parse.js';
export const MAX_ROWS=50;
export function rowCap(value=MAX_ROWS):number {
  if(!Number.isFinite(value) || value<1) reject('cost','Row limit must be a positive finite number');
  return Math.min(MAX_ROWS,Math.floor(value));
}
export async function withTimeout<T>(conn:DuckDBConnection, action:(check:()=>void)=>Promise<T>, timeoutMs=5000):Promise<T> {
  if(!Number.isFinite(timeoutMs) || timeoutMs<1 || timeoutMs>30000) reject('cost','Timeout must be between 1 and 30000 ms');
  let timedOut=false;
  const timer=setTimeout(()=>{timedOut=true;conn.interrupt();},timeoutMs);
  timer.unref?.();
  const check=()=>{if(timedOut) reject('cost','Query timeout exceeded',{timeoutMs});};
  try {
    const result=await action(check);
    if(timedOut) reject('cost','Query timeout exceeded',{timeoutMs});
    return result;
  } catch(error) {
    if(timedOut) reject('cost','Query timeout exceeded',{timeoutMs});
    if(error instanceof ContractError) throw error;
    reject('execution','Query execution rejected',String(error));
  } finally {clearTimeout(timer);}
}
export const MAX_RESPONSE_BYTES=512*1024;
export async function lockQueryConnection(conn:DuckDBConnection,check:()=>void=()=>{}):Promise<void> {
  check();
  await conn.run("SET memory_limit = '512MB'");
  check();
  await conn.run('SET threads = 2');
  check();
  await conn.run("SET max_temp_directory_size = '0B'");
  check();
  await conn.run('SET autoinstall_known_extensions = false');
  check();
  await conn.run('SET autoload_known_extensions = false');
  check();
  await conn.run('SET allow_community_extensions = false');
  check();
  await conn.run('SET allow_unsigned_extensions = false');
  check();
  await conn.run('SET enable_external_access = false');
  check();
  await conn.run('SET lock_configuration = true');
}
