import fs from 'node:fs';
import {parseUniqueJson} from './config-json.js';
import type {DuckDBValue} from '@duckdb/node-api';
import {type Ast, reject, walk} from './parse.js';
import {quoteIdent} from '../csv-loader.js';
export type Provenance='verified'|'metric'|'free_sql';
export interface Metric {column:string; dimensions:string[]; filters?:Record<string,string|number|boolean>}
export interface SemanticConfig {metrics:Record<string,Metric>; templates:Record<string,{sql:string; parameters:string[]}>}
export type QueryRequest=string|{template:string; parameters:Record<string,DuckDBValue>}|{metric:string; filters:Record<string,DuckDBValue>};

/** Deliberately small YAML subset: indentation maps/lists, scalar values, JSON flow values.
 * Anchors, tags, multiline scalars and implicit dates are unsupported and fail closed. */
export function parseConfigText(text:string):unknown {
  if(/^[\s]*[\[{]/.test(text)) return parseUniqueJson(text);
  const lines=text.split(/\r?\n/).filter(s=>s.trim() && !s.trimStart().startsWith('#')).map(s=>{
    if(s.includes('\t')) throw new Error('YAML tabs are unsupported');
    return {indent:s.length-s.trimStart().length,text:s.trim()};
  });
  let pos=0;
  const scalar=(s:string):unknown=>{
    if(!s) return null;
    if(/^[\[{"]/.test(s)) return parseUniqueJson(s);
    if(/^[\d-]|^(true|false|null)$/.test(s)) {try{return parseUniqueJson(s);}catch{/* plain scalar */}}
    if(s.length>=2 && s.startsWith("'") && s.endsWith("'")) return s.slice(1,-1).replaceAll("''","'");
    if(/^[!&*|>]/.test(s)) throw new Error('Unsupported YAML scalar');
    return s;
  };
  function block(indent:number):any {
    const list=lines[pos]?.text.startsWith('- ');
    const result:any=list?[]:Object.create(null);
    while(pos<lines.length && lines[pos].indent===indent) {
      const line=lines[pos++].text;
      if(list) {
        if(!line.startsWith('- ')) throw new Error('Mixed YAML list/map');
        result.push(scalar(line.slice(2)));
      } else {
        const match=/^([\p{L}_][\p{L}\p{N}_.-]*):(?:\s+(.*))?$/u.exec(line);
        if(!match || Object.hasOwn(result,match[1])) throw new Error('Invalid or duplicate YAML key');
        result[match[1]]=match[2]!==undefined?scalar(match[2]):
          pos<lines.length && lines[pos].indent>indent?block(lines[pos].indent):null;
      }
    }
    return result;
  }
  const result=lines.length?block(lines[0].indent):{};
  if(pos!==lines.length) throw new Error('Invalid YAML indentation');
  return result;
}
const ident=(s:unknown):s is string=>typeof s==='string' && /^[\p{L}_][\p{L}\p{N}_]*$/u.test(s);
const columnName=(s:unknown):s is string=>typeof s==='string' && s.trim().length>0 && !/[\u0000-\u001f]/.test(s);
export function loadSemanticConfig(file:string):SemanticConfig {
  try {
    const raw=parseConfigText(fs.readFileSync(file,'utf8')) as SemanticConfig;
    if(!raw || typeof raw!=='object') throw new Error('Expected semantic map');
    if(Array.isArray(raw) || Object.keys(raw).some(k=>!['metrics','templates'].includes(k))) throw new Error('Unknown semantic section');
    for(const section of [raw.metrics??{},raw.templates??{}])
      if(!section || typeof section!=='object' || Array.isArray(section)) throw new Error('Semantic sections must be maps');
    const config:SemanticConfig={metrics:raw.metrics??{},templates:raw.templates??{}};
    if(!Object.keys(config.metrics).every(ident) || !Object.keys(config.templates).every(ident)) throw new Error('Invalid metric or template key');
    for(const m of Object.values(config.metrics)) {
      if(!m || Object.keys(m).some(k=>!['column','dimensions','filters'].includes(k)) || !columnName(m.column) || !Array.isArray(m.dimensions) || !m.dimensions.length || !m.dimensions.every(columnName))
        throw new Error('Metric requires column and nonempty dimensions');
      if(m.filters!==undefined && m.filters!==null &&
        (typeof m.filters!=='object' || Array.isArray(m.filters))) throw new Error('Metric filters must be a map');
      for(const [key,value] of Object.entries(m.filters??{}))
        if(!m.dimensions.includes(key) || !['string','number','boolean'].includes(typeof value)) throw new Error('Invalid metric filter');
    }
    for(const t of Object.values(config.templates))
      if(!t || Object.keys(t).some(k=>!['sql','parameters'].includes(k)) || typeof t.sql!=='string' || !Array.isArray(t.parameters) || !t.parameters.every(ident) || new Set(t.parameters).size!==t.parameters.length)
        throw new Error('Invalid reviewed template');
    return config;
  } catch(error) {reject('semantic','Invalid semantic configuration',String(error));}
}
export function resolveQuery(
  request:QueryRequest,
  config?:SemanticConfig,
  options?:{varcharColumns?:ReadonlySet<string>},
):{sql:string; values:Record<string,DuckDBValue>; provenance:Provenance} {
  if(typeof request==='string') return {sql:request,values:{},provenance:'free_sql'};
  if('template' in request) {
    const t=config && Object.hasOwn(config.templates,request.template)?config.templates[request.template]:undefined;
    if(!t || Object.keys(request.parameters).some(k=>!t.parameters.includes(k)) || t.parameters.some(k=>!Object.hasOwn(request.parameters,k)))
      reject('semantic','Unknown template or mismatched parameters');
    validateLiterals(request.parameters);
    return {sql:t.sql,values:request.parameters,provenance:'verified'};
  }
  const m=config && Object.hasOwn(config.metrics,request.metric)?config.metrics[request.metric]:undefined;
  if(!m || Object.keys(request.filters).some(k=>!m.dimensions.includes(k))) reject('semantic','Unknown metric or dimension');
  for(const [key,value] of Object.entries(m.filters??{}))
    if(Object.hasOwn(request.filters,key) && request.filters[key]!==value)
      reject('semantic','Filter conflicts with the registered metric',{dimension:key});
  const filters={...request.filters,...m.filters};
  if(m.dimensions.some(k=>!Object.hasOwn(filters,k))) reject('semantic','Metric requires all dimension filters',{dimensions:m.dimensions});
  validateLiterals(filters);
  const values:Record<string,DuckDBValue>={};
  const where=m.dimensions.map((key,i)=>{values['d'+i]=filters[key];return quoteIdent(key)+' = $d'+i;}).join(' AND ');
  const colExpr=options?.varcharColumns?.has(m.column.toLowerCase())
    ?'CAST(NULLIF(TRIM('+quoteIdent(m.column)+"), '') AS DOUBLE)"
    :quoteIdent(m.column);
  return {sql:'SELECT SUM('+colExpr+') AS value FROM clean_verified_view WHERE '+where,values,provenance:'metric'};
}
function validateLiterals(values:Record<string,DuckDBValue>):void {
  if(Object.values(values).some(v=>v===null || !['string','number','boolean'].includes(typeof v) || (typeof v==='number' && !Number.isFinite(v))))
    reject('semantic','Parameters must be finite, non-null scalar literals');
}
function column(n:Ast):string|undefined {return n?.class==='COLUMN_REF'?String(n.column_names?.at(-1)).toLowerCase():undefined;}
function constrainedValue(n:Ast,dimension:string,values:Record<string,DuckDBValue>):string|undefined {
  if(!n) return undefined;
  if(n.type==='CONJUNCTION_AND') {
    for(const child of n.children) {
      const value=constrainedValue(child,dimension,values);
      if(value!==undefined) return value;
    }
    return undefined;
  }
  if(n.type==='CONJUNCTION_OR') {
    const branches=n.children.map((c:Ast)=>constrainedValue(c,dimension,values));
    return branches.length && branches[0]!==undefined && branches.every((v:unknown)=>v===branches[0])?branches[0]:undefined;
  }
  function literal(e:Ast):string|undefined {
    if(e?.class==='PARAMETER') {
      const value=Object.hasOwn(values,e.identifier)?values[e.identifier]:undefined;
      if(value!==null && value!==undefined) return typeof value+':'+JSON.stringify(value);
    }
    if(e?.class==='CONSTANT' && e.literal && e.literal.kind!=='NULL' && e.literal.kind!=='NULL_LITERAL') {
      const {kind,text}=e.literal;
      if(kind==='STRING') return 'string:'+JSON.stringify(text);
      if(kind==='BOOLEAN') return 'boolean:'+text;
      return JSON.stringify(e.literal);
    }
    return undefined;
  }
  if(n.type!=='COMPARE_EQUAL') return undefined;
  if(column(n.left)===dimension) return literal(n.right);
  if(column(n.right)===dimension) return literal(n.left);
  return undefined;
}
function accessesClean(ast:unknown):boolean {
  let found=false;
  walk(ast,n=>{if(n.type==='BASE_TABLE' && String(n.table_name).toLowerCase()==='clean_verified_view') found=true;});
  return found;
}
/** Keep aggregate detection within its SELECT scope; scalar subqueries are checked separately. */
function walkExpression(value:unknown,visit:(node:Ast)=>void):void {
  if(!value || typeof value!=='object') return;
  if(Array.isArray(value)) {for(const child of value) walkExpression(child,visit);return;}
  const node=value as Ast;
  if(node.type==='SELECT_NODE' || node.type==='SET_OPERATION_NODE') return;
  visit(node);
  for(const child of Object.values(node)) walkExpression(child,visit);
}
export function checkMetricMix(ast:Ast,config?:SemanticConfig,values:Record<string,DuckDBValue>={}):void {
  if(!config || !Object.keys(config.metrics).length || !accessesClean(ast)) return;
  // Until column lineage is available, derived relations cannot rename protected columns out of the guard.
  let derived=false;
  walk(ast,n=>{if(((n.type==='SUBQUERY' || n.type==='JOIN') && accessesClean(n)) || accessesClean(n.cte_map) ||
    (n.type==='BASE_TABLE' && accessesClean(n) && (n.column_name_alias?.length??0)>0)) derived=true;});
  if(derived) reject('semantic','Metric-mix queries require direct safe-view access; derived or joined column lineage is not supported');
  walk(ast,n=>{
    if(n.type!=='SELECT_NODE' || !accessesClean(n)) return;
    for(const m of Object.values(config.metrics)) {
      let aggregates=false;
      const windows:Ast[]=[];
      for(const expression of [...n.select_list,n.having,n.qualify,...n.modifiers]) walkExpression(expression,e=>{
        if(e.class==='FUNCTION' && ['sum','avg','total','min','max','median','list','array_agg','first','last','any_value','stddev','variance','stddev_pop','stddev_samp','var_pop','var_samp','string_agg'].includes(String(e.function_name??'').toLowerCase())) {
          // Guard aggregates conservatively: STAR/COLUMNS must not hide protected columns.
          aggregates=true;
        }
        if(String(e.type).startsWith('WINDOW_')) windows.push(e);
      });
      if(!aggregates && !windows.length) continue;
      for(const dimension of m.dimensions) {
        const dim=dimension.toLowerCase();
        const indexes=n.group_expressions.map((e:Ast,i:number)=>column(e)===dim?i:-1).filter((i:number)=>i>=0);
        const grouped=indexes.length && n.group_sets.length && n.group_sets.every((s:number[])=>indexes.some((i:number)=>s.includes(i)));
        const constrained=constrainedValue(n.where_clause,dim,values)!==undefined;
        if(aggregates && !grouped && !constrained)
          reject('semantic','metric_mix_guard: filter or GROUP BY the required dimension',{column:m.column,dimension:dim});
        // GROUP BY protects the input aggregates, but windows can recombine their groups.
        if(!constrained && windows.some(w=>!w.partitions?.some((p:Ast)=>column(p)===dim)))
          reject('semantic','metric_mix_guard: filter or PARTITION BY the required dimension for every window',{column:m.column,dimension:dim});
      }
    }
  });
}
export class QueryFeedback {
  private readonly counts:Record<Provenance,{up:number;down:number}>={verified:{up:0,down:0},metric:{up:0,down:0},free_sql:{up:0,down:0}};
  record(provenance:Provenance,vote:'up'|'down',correction?:string) {
    this.counts[provenance][vote]++;
    return correction?{status:'pending_review' as const,provenance,correction}:undefined;
  }
  summary(){return structuredClone(this.counts);}
}
