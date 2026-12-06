import fs from 'node:fs';
import {parseUniqueJson} from './config-json.js';
import type {DuckDBValue} from '@duckdb/node-api';
import {type Ast, reject, walk} from './parse.js';
import {quoteIdent} from '../csv-loader.js';
export type Provenance='verified'|'metric'|'free_sql';
export type DimensionSpec=string|string[];
export interface NonAdditiveRule {
  dimension:string;
  values:string[];
  equivalentValues?:Record<string,string[]>;
  forbiddenAggregates?:string[];
  reason?:string;
}
export interface Metric {column:string; dimensions:DimensionSpec[]; filters?:Record<string,string|number|boolean>; nonAdditive?:NonAdditiveRule[]}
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
const AGGREGATE_FUNCTIONS=new Set(['sum','avg','total','min','max','median','list','array_agg','first','last','any_value','stddev','variance','stddev_pop','stddev_samp','var_pop','var_samp','string_agg']);
const NON_ADDITIVE_KNOWN_AGGREGATES=new Set([...AGGREGATE_FUNCTIONS,'count','count_star']);

function flattenDimensionSpecs(dimensions:readonly DimensionSpec[]):string[] {
  return dimensions.flatMap(d=>Array.isArray(d)?d:[d]);
}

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
      if(!m || typeof m!=='object' || Array.isArray(m) || Object.keys(m).some(k=>!['column','dimensions','filters','nonAdditive'].includes(k)) || !columnName(m.column) || !Array.isArray(m.dimensions) || !m.dimensions.length)
        throw new Error('Metric requires column and nonempty dimensions');
      for(const dim of m.dimensions) {
        if(Array.isArray(dim)) {
          if(!dim.length || !dim.every(columnName) || new Set(dim.map(d=>d.toLowerCase())).size!==dim.length) {
            throw new Error('Invalid dimension equivalence group');
          }
        } else if(!columnName(dim)) {
          throw new Error('Invalid dimension name');
        }
      }
      const allDims=flattenDimensionSpecs(m.dimensions);
      if(m.filters!==undefined && m.filters!==null &&
        (typeof m.filters!=='object' || Array.isArray(m.filters))) throw new Error('Metric filters must be a map');
      for(const [key,value] of Object.entries(m.filters??{}))
        if(!allDims.includes(key) || !['string','number','boolean'].includes(typeof value)) throw new Error('Invalid metric filter');
      if(m.nonAdditive!==undefined) {
        if(!Array.isArray(m.nonAdditive)) throw new Error('Metric nonAdditive must be an array');
        for(const rule of m.nonAdditive) {
          if(!rule || typeof rule!=='object' || Array.isArray(rule) ||
            Object.keys(rule).some(k=>!['dimension','values','equivalentValues','forbiddenAggregates','reason'].includes(k))) {
            throw new Error('Invalid nonAdditive entry');
          }
          if(!columnName(rule.dimension) || !Array.isArray(rule.values) || !rule.values.length ||
            !rule.values.every(v=>typeof v==='string' && v.trim().length>0)) {
            throw new Error('nonAdditive requires valid dimension and non-empty values');
          }
          if(rule.equivalentValues!==undefined) {
            if(!rule.equivalentValues || typeof rule.equivalentValues!=='object' || Array.isArray(rule.equivalentValues)) {
              throw new Error('nonAdditive equivalentValues must be a map');
            }
            for(const [eqCol,eqVals] of Object.entries(rule.equivalentValues)) {
              if(!columnName(eqCol) || !Array.isArray(eqVals) || !eqVals.length ||
                !eqVals.every(v=>typeof v==='string' && v.trim().length>0)) {
                throw new Error('Invalid nonAdditive equivalentValues entry');
              }
            }
          }
          if(rule.forbiddenAggregates!==undefined) {
            if(!Array.isArray(rule.forbiddenAggregates) || !rule.forbiddenAggregates.length ||
              !rule.forbiddenAggregates.every(fn=>typeof fn==='string' && NON_ADDITIVE_KNOWN_AGGREGATES.has(fn.trim().toLowerCase()))) {
              throw new Error('Invalid nonAdditive forbiddenAggregates');
            }
          }
          if(rule.reason!==undefined && typeof rule.reason!=='string') {
            throw new Error('nonAdditive reason must be a string');
          }
        }
      }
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
  const groups=m?m.dimensions.map(d=>Array.isArray(d)?d:[d]):[];
  const allDims=groups.flat();
  if(!m || Object.keys(request.filters).some(k=>!allDims.includes(k))) reject('semantic','Unknown metric or dimension');
  for(const [key,value] of Object.entries(m.filters??{}))
    if(Object.hasOwn(request.filters,key) && request.filters[key]!==value)
      reject('semantic','Filter conflicts with the registered metric',{dimension:key});
  const filters={...request.filters,...m.filters};
  if(groups.some(group=>!group.some(k=>Object.hasOwn(filters,k)))) reject('semantic','Metric requires all dimension filters',{dimensions:m.dimensions});
  validateLiterals(filters);
  for(const rule of m.nonAdditive??[]) {
    const forbidden=new Set((rule.forbiddenAggregates??['sum','total']).map(s=>s.toLowerCase()));
    if(!forbidden.has('sum')) continue;
    const checks:Array<[string,Set<string>]>=[
      [rule.dimension,new Set(rule.values.map(v=>v.trim().toLowerCase()))],
      ...Object.entries(rule.equivalentValues??{}).map(
        ([col,vals]):[string,Set<string>]=>[col,new Set(vals.map(v=>v.trim().toLowerCase()))],
      ),
    ];
    let pinnedBad=false;
    let pinnedGood=false;
    for(const [col,badSet] of checks) {
      if(!Object.hasOwn(filters,col)) continue;
      const norm=String(filters[col]).trim().toLowerCase();
      if(badSet.has(norm)) pinnedBad=true;
      else pinnedGood=true;
    }
    if(pinnedBad || !pinnedGood) {
      reject('semantic',`metric_mix_guard: non-additive values on '${rule.dimension}' forbid SUM(); filter to an additive value or use AVG/MIN/MAX`,{
        column:m.column,
        dimension:rule.dimension,
        aggregate:'sum',
        nonAdditiveValues:rule.values.slice(0,6),
        ...(rule.reason?{reason:rule.reason}:{}),
      });
    }
  }
  const values:Record<string,DuckDBValue>={};
  const filterKeys=Object.keys(filters);
  const where=filterKeys.map((key,i)=>{values['d'+i]=filters[key];return quoteIdent(key)+' = $d'+i;}).join(' AND ');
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
type DimensionConstraint =
  | { kind:'eq'; value:string }
  | { kind:'in'; values:string[] }
  | { kind:'excluded'; values:string[] }
  | { kind:'none' };

function extractRawLiteral(e:Ast,values:Record<string,DuckDBValue>):string|undefined {
  if(e?.class==='PARAMETER') {
    const value=Object.hasOwn(values,e.identifier)?values[e.identifier]:undefined;
    if(value!==null && value!==undefined) return String(value).trim().toLowerCase();
  }
  if(e?.class==='CONSTANT' && e.literal && e.literal.kind!=='NULL' && e.literal.kind!=='NULL_LITERAL') {
    return String(e.literal.text??'').trim().toLowerCase();
  }
  return undefined;
}

function analyzeDimensionConstraint(whereNode:Ast,dimLower:string,values:Record<string,DuckDBValue>):DimensionConstraint {
  if(!whereNode) return {kind:'none'};
  if(whereNode.type==='CONJUNCTION_AND') {
    const eqValues:string[]=[];
    const inLists:string[][]=[];
    const excluded=new Set<string>();
    for(const child of whereNode.children??[]) {
      const sub=analyzeDimensionConstraint(child,dimLower,values);
      if(sub.kind==='eq') eqValues.push(sub.value);
      else if(sub.kind==='in') inLists.push(sub.values);
      else if(sub.kind==='excluded') for(const v of sub.values) excluded.add(v);
    }
    if(eqValues.length>0) {
      const uniqueEq=[...new Set(eqValues)];
      if(uniqueEq.length>1) return {kind:'in',values:[]};
      const v=uniqueEq[0];
      if(excluded.has(v) || inLists.some(list=>!list.includes(v))) return {kind:'in',values:[]};
      return {kind:'eq',value:v};
    }
    if(inLists.length>0) {
      let allowed=[...new Set(inLists[0])];
      for(const list of inLists.slice(1)) {
        const s=new Set(list);
        allowed=allowed.filter(v=>s.has(v));
      }
      allowed=allowed.filter(v=>!excluded.has(v));
      return {kind:'in',values:allowed};
    }
    if(excluded.size>0) return {kind:'excluded',values:[...excluded]};
    return {kind:'none'};
  }
  if(whereNode.type==='CONJUNCTION_OR') {
    const branches=(whereNode.children??[]).map((c:Ast)=>analyzeDimensionConstraint(c,dimLower,values));
    if(!branches.length) return {kind:'none'};
    if(branches.every((b:DimensionConstraint)=>b.kind==='eq' || b.kind==='in')) {
      const union=new Set<string>();
      for(const b of branches) {
        if(b.kind==='eq') union.add(b.value);
        else if(b.kind==='in') for(const v of b.values) union.add(v);
      }
      const list=[...union];
      return list.length===1?{kind:'eq',value:list[0]}:{kind:'in',values:list};
    }
    if(branches.every((b:DimensionConstraint)=>b.kind==='excluded')) {
      let inter=new Set<string>(branches[0].values);
      for(const b of branches.slice(1)) {
        const s=new Set(b.values);
        inter=new Set([...inter].filter(v=>s.has(v)));
      }
      return inter.size>0?{kind:'excluded',values:[...inter]}:{kind:'none'};
    }
    return {kind:'none'};
  }
  if(whereNode.type==='OPERATOR_NOT') {
    const inner=whereNode.children?.[0];
    if(!inner) return {kind:'none'};
    if(inner.type==='COMPARE_EQUAL') {
      const sub=analyzeDimensionConstraint(inner,dimLower,values);
      return sub.kind==='eq'?{kind:'excluded',values:[sub.value]}:{kind:'none'};
    }
    if(inner.type==='COMPARE_IN') {
      const sub=analyzeDimensionConstraint(inner,dimLower,values);
      return sub.kind==='in'?{kind:'excluded',values:sub.values}:{kind:'none'};
    }
    return {kind:'none'};
  }
  if(whereNode.type==='COMPARE_EQUAL') {
    const lit=column(whereNode.left)===dimLower?extractRawLiteral(whereNode.right,values)
      :column(whereNode.right)===dimLower?extractRawLiteral(whereNode.left,values):undefined;
    return lit!==undefined?{kind:'eq',value:lit}:{kind:'none'};
  }
  if(whereNode.type==='COMPARE_NOTEQUAL') {
    const lit=column(whereNode.left)===dimLower?extractRawLiteral(whereNode.right,values)
      :column(whereNode.right)===dimLower?extractRawLiteral(whereNode.left,values):undefined;
    return lit!==undefined?{kind:'excluded',values:[lit]}:{kind:'none'};
  }
  if(whereNode.type==='COMPARE_IN' || whereNode.type==='COMPARE_NOT_IN') {
    const children=(whereNode.children??[]) as Ast[];
    if(children.length<2 || column(children[0])!==dimLower) return {kind:'none'};
    const lits:string[]=[];
    for(const item of children.slice(1)) {
      const lit=extractRawLiteral(item,values);
      if(lit===undefined) return {kind:'none'};
      lits.push(lit);
    }
    const dedup=[...new Set(lits)];
    return whereNode.type==='COMPARE_IN'?{kind:'in',values:dedup}:{kind:'excluded',values:dedup};
  }
  return {kind:'none'};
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
      const usedAggFns=new Set<string>();
      const windows:Ast[]=[];
      for(const expression of [...n.select_list,n.having,n.qualify,...n.modifiers]) walkExpression(expression,e=>{
        const fn=String(e.function_name??'').toLowerCase();
        if(e.class==='FUNCTION' && AGGREGATE_FUNCTIONS.has(fn)) {
          // Guard aggregates conservatively: STAR/COLUMNS must not hide protected columns.
          aggregates=true;
          usedAggFns.add(fn);
        }
        if(String(e.type).startsWith('WINDOW_')) {
          windows.push(e);
          if(e.type==='WINDOW_AGGREGATE' && AGGREGATE_FUNCTIONS.has(fn)) {
            usedAggFns.add(fn);
          }
        }
      });
      if(!aggregates && !windows.length) continue;
      for(const dimSpec of m.dimensions) {
        const group=(Array.isArray(dimSpec)?dimSpec:[dimSpec]).map(d=>d.toLowerCase());
        const constrained=group.some(dim=>constrainedValue(n.where_clause,dim,values)!==undefined);
        const grouped=group.some(dim=>{
          const indexes=n.group_expressions.map((e:Ast,i:number)=>column(e)===dim?i:-1).filter((i:number)=>i>=0);
          return indexes.length>0 && n.group_sets.length>0 && n.group_sets.every((s:number[])=>indexes.some((i:number)=>s.includes(i)));
        });
        if(aggregates && !grouped && !constrained)
          reject('semantic','metric_mix_guard: filter or GROUP BY the required dimension',{column:m.column,dimension:group.join(' | ')});
        // GROUP BY protects the input aggregates, but windows can recombine their groups.
        if(!constrained && windows.some(w=>!group.some(dim=>w.partitions?.some((p:Ast)=>column(p)===dim))))
          reject('semantic','metric_mix_guard: filter or PARTITION BY the required dimension for every window',{column:m.column,dimension:group.join(' | ')});
      }
      for(const rule of m.nonAdditive??[]) {
        const forbidden=new Set((rule.forbiddenAggregates??['sum','total']).map(s=>s.toLowerCase()));
        const hitFn=[...usedAggFns].find(fn=>forbidden.has(fn));
        if(!hitFn) continue;
        const checks:Array<[string,Set<string>]>=[
          [rule.dimension.toLowerCase(),new Set(rule.values.map(v=>v.trim().toLowerCase()))],
          ...Object.entries(rule.equivalentValues??{}).map(
            ([col,vals]):[string,Set<string>]=>[col.toLowerCase(),new Set(vals.map(v=>v.trim().toLowerCase()))],
          ),
        ];
        let explicitlyBad=false;
        let safelyFiltered=false;
        for(const [colLower,badSet] of checks) {
          const constraint=analyzeDimensionConstraint(n.where_clause,colLower,values);
          if(constraint.kind==='eq') {
            if(badSet.has(constraint.value)) explicitlyBad=true;
            else safelyFiltered=true;
          } else if(constraint.kind==='in') {
            if(constraint.values.some(v=>badSet.has(v))) explicitlyBad=true;
            else if(constraint.values.length>0 && constraint.values.every(v=>!badSet.has(v))) safelyFiltered=true;
          } else if(constraint.kind==='excluded') {
            if([...badSet].every(bad=>constraint.values.includes(bad))) safelyFiltered=true;
          }
        }
        if(explicitlyBad || !safelyFiltered) {
          reject('semantic',`metric_mix_guard: non-additive values on '${rule.dimension}' forbid ${hitFn.toUpperCase()}(); filter to an additive value or use AVG/MIN/MAX`,{
            column:m.column,
            dimension:rule.dimension,
            aggregate:hitFn,
            nonAdditiveValues:rule.values.slice(0,6),
            ...(rule.reason?{reason:rule.reason}:{}),
          });
        }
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
