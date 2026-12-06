import {type Ast, reject} from './parse.js';
export const SAFE_VIEWS=new Set(['clean_verified_view','quarantine_summary_view','audit_lineage_log']);
const nodes=new Set(['SELECT_NODE','SET_OPERATION_NODE','RECURSIVE_CTE_NODE','CTE_NODE',
  'BASE_TABLE','TABLE_FUNCTION','SUBQUERY','JOIN','EMPTY','EXPRESSION_LIST',
  'VALUE_PARAMETER','FUNCTION','COLUMN_REF','VALUE_CONSTANT','STAR','TYPE','OPERATOR_CAST','CASE_EXPR',
  'COMPARE_EQUAL','COMPARE_NOTEQUAL','COMPARE_LESSTHAN','COMPARE_GREATERTHAN',
  'COMPARE_LESSTHANOREQUALTO','COMPARE_GREATERTHANOREQUALTO','COMPARE_DISTINCT_FROM','COMPARE_NOT_DISTINCT_FROM',
  'CONJUNCTION_AND','CONJUNCTION_OR','OPERATOR_NOT','OPERATOR_IS_NULL','OPERATOR_IS_NOT_NULL',
  'COMPARE_IN','COMPARE_NOT_IN','COMPARE_BETWEEN','COMPARE_NOT_BETWEEN',
  'OPERATOR_COALESCE','OPERATOR_NULLIF','OPERATOR_IS_TRUE','OPERATOR_IS_FALSE',
  'ASCENDING','DESCENDING','ORDER_DEFAULT','ORDER_MODIFIER','LIMIT_MODIFIER','DISTINCT_MODIFIER','LIMIT_PERCENT_MODIFIER',
  'WINDOW_AGGREGATE','WINDOW_ROW_NUMBER','WINDOW_RANK','WINDOW_DENSE_RANK','WINDOW_LEAD','WINDOW_LAG']);
const functions=new Set(['count','count_star','sum','avg','total','min','max','median','stddev','stddev_pop','stddev_samp',
  'variance','var_pop','var_samp','first','last','any_value','string_agg','list','array_agg',
  'round','floor','ceil','ceiling','abs','sqrt','pow','power','length','lower','upper','trim','ltrim','rtrim',
  'substring','substr','concat','concat_ws','replace','regexp_matches','regexp_replace','nullif',
  'date_part','date_trunc','strftime','strptime','try_strptime','typeof','isfinite',
  '+','-','*','/','//','%','~~','!~~','~~*','!~~*','range','generate_series']);
export function validateAst(ast:Ast):void {
  function visit(value:unknown, inherited:Set<string>):void {
    if(!value || typeof value!=='object') return;
    if(Array.isArray(value)) {for(const child of value) visit(child,inherited);return;}
    const n=value as Ast;
    const ctes=new Set(inherited);
    // DuckDB may bind a self/forward reference to a physical table.
    // Validate each definition before making its name visible.
    for(const entry of n.cte_map?.map??[]) {
      const name=String(entry.key).toLowerCase();
      const definitionScope=new Set(ctes);
      definitionScope.delete(name);
      visit(entry.value,definitionScope);
      ctes.add(name);
    }
    if(n.type && !nodes.has(n.type)) reject('allowlist','Unsupported AST node',{type:n.type});
    if(n.type==='TYPE' && (n.catalog || n.schema || !['VARCHAR','BOOLEAN','TINYINT','SMALLINT','INTEGER','BIGINT','HUGEINT','UTINYINT','USMALLINT','UINTEGER','UBIGINT','UHUGEINT','FLOAT','DOUBLE','DECIMAL','DATE','TIME','TIMESTAMP','TIMESTAMP WITH TIME ZONE'].includes(n.type_name)))
      reject('allowlist','Type is not approved',{type:n.type_name});
    if(n.type==='BASE_TABLE') {
      const name=String(n.table_name).toLowerCase();
      if(n.catalog_name || (n.schema_name && String(n.schema_name).toLowerCase()!=='main') ||
        (!SAFE_VIEWS.has(name) && !(ctes.has(name) && !n.schema_name)))
        reject('allowlist','Access denied to relation',{table:name,schema:n.schema_name,catalog:n.catalog_name});
    }
    if(n.type==='TABLE_FUNCTION' && !['range','generate_series'].includes(String(n.function?.function_name??'').toLowerCase()))
      reject('allowlist','Table function is forbidden',{function:n.function?.function_name});
    if(n.class==='WINDOW' && (n.catalog || n.schema))
      reject('allowlist','Window function namespace is not approved',{function:n.function_name,schema:n.schema,catalog:n.catalog});
    // Scalar functions can also read files or invoke dynamic SQL; fail closed on unknown names.
    if((n.class==='FUNCTION' || n.type==='WINDOW_AGGREGATE') &&
      (n.catalog || n.schema || !functions.has(String(n.function_name).toLowerCase())))
      reject('allowlist','Function is not approved',{function:n.function_name});
    for(const [key,child] of Object.entries(n)) {
      if(key==='cte_map') continue;
      if(n.type==='RECURSIVE_CTE_NODE' && key==='right') {
        const recursiveScope=new Set(ctes);
        recursiveScope.add(String(n.cte_name).toLowerCase());
        visit(child,recursiveScope);
      } else visit(child,ctes);
    }
  }
  visit(ast,new Set());
}
