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
const FREE_TEXT_SLICING_MUTATING_FNS=new Set([
  'substr','substring','left','right','mid','replace','regexp_replace','reverse',
  'lower','upper','concat','concat_ws',
  'min','max','first','last','any_value',
  'length','char_length','character_length','octet_length','bit_length','strlen',
  'instr','strpos','position','contains','starts_with','ends_with','prefix','suffix','ascii','unicode',
  'string_agg','list','array_agg',
  '~~','!~~','~~*','!~~*','regexp_matches','like_escape','ilike_escape','not_like_escape','not_ilike_escape',
]);
const TWO_ARG_TRIM_FNS=new Set(['trim','ltrim','rtrim']);
const RANKING_WINDOW_TYPES=new Set(['WINDOW_ROW_NUMBER','WINDOW_RANK','WINDOW_DENSE_RANK']);

function isEmptyStringLiteralNode(node:unknown):boolean {
  if(!node || typeof node!=='object') return false;
  const n=node as Ast;
  return n.type==='VALUE_CONSTANT' && n.literal?.kind==='STRING' && n.literal?.text==='';
}

function findFreeTextColumnRef(value:unknown, freeTextCols:ReadonlySet<string>):string|undefined {
  if(!value || typeof value!=='object' || freeTextCols.size===0) return undefined;
  if(Array.isArray(value)) {
    for(const child of value) {
      const hit=findFreeTextColumnRef(child,freeTextCols);
      if(hit) return hit;
    }
    return undefined;
  }
  const n=value as Ast;
  if(n.type==='COLUMN_REF' && Array.isArray(n.column_names) && n.column_names.length>0) {
    const rawCol=String(n.column_names[n.column_names.length-1]??'');
    if(rawCol && freeTextCols.has(rawCol.toLowerCase())) return rawCol;
  }
  for(const child of Object.values(n)) {
    const hit=findFreeTextColumnRef(child,freeTextCols);
    if(hit) return hit;
  }
  return undefined;
}

function collectFromTableFreeTextAliases(fromTable:unknown, activeFreeText:ReadonlySet<string>, out:Set<string>):void {
  if(!fromTable || typeof fromTable!=='object') return;
  const ft=fromTable as Ast;
  if(ft.type==='SUBQUERY' && ft.subquery?.node) {
    const subAliases=Array.isArray(ft.column_name_alias)?(ft.column_name_alias as string[]):undefined;
    for(const col of collectQueryFreeTextOutputs(ft.subquery.node,activeFreeText,subAliases)) {
      out.add(col);
    }
    return;
  }
  if(ft.type==='JOIN') {
    collectFromTableFreeTextAliases(ft.left,activeFreeText,out);
    collectFromTableFreeTextAliases(ft.right,activeFreeText,out);
  }
}

function collectSelectListFreeTextAliases(selectList:readonly Ast[], freeText:Set<string>):boolean {
  let changed=false;
  const addAlias=(name:string):void=>{
    const lower=name.toLowerCase();
    if(lower && !freeText.has(lower)) {
      freeText.add(lower);
      changed=true;
    }
  };
  for(const item of selectList) {
    if(!item || typeof item!=='object') continue;
    if(item.type==='STAR') {
      if(Array.isArray(item.rename_list)) {
        for(const ren of item.rename_list as Ast[]) {
          const rawKey=ren?.column_name??ren?.key;
          const oldCol=(typeof rawKey==='object'&&rawKey!==null
            ? String((rawKey as Record<string,unknown>).column_name??(rawKey as Record<string,unknown>).column??'')
            : String(rawKey??'')).toLowerCase();
          const newCol=String(ren?.new_name??ren?.value??'').toLowerCase();
          if(oldCol && newCol && freeText.has(oldCol)) addAlias(newCol);
        }
      }
      if(Array.isArray(item.replace_list)) {
        for(const rep of item.replace_list as Ast[]) {
          const targetCol=String(rep?.key??rep?.column_name??'').toLowerCase();
          if(targetCol && findFreeTextColumnRef(rep?.value,freeText)) {
            addAlias(targetCol);
          }
        }
      }
      continue;
    }
    const explicitAlias=typeof item.alias==='string' && item.alias?item.alias:'';
    if(!explicitAlias) continue;
    const isSafeCountAlias=
      (item.type==='FUNCTION' || item.class==='FUNCTION') &&
      ['count','count_star'].includes(String(item.function_name??'').toLowerCase()) &&
      !item.filter &&
      (!item.order_bys || (Array.isArray(item.order_bys.orders) && item.order_bys.orders.length===0));
    if(isSafeCountAlias) continue;
    if(findFreeTextColumnRef(item,freeText)) {
      addAlias(explicitAlias);
    }
  }
  return changed;
}

export function collectQueryFreeTextOutputs(node:unknown, activeFreeText:ReadonlySet<string>, positionalAliases?:readonly string[]):Set<string> {
  const out=new Set<string>();
  if(!node || typeof node!=='object') return out;
  const n=node as Ast;
  if(n.query_node) {
    const aliases=(positionalAliases && positionalAliases.length>0)
      ? positionalAliases
      : (Array.isArray(n.aliases)?(n.aliases as string[]):undefined);
    return collectQueryFreeTextOutputs(n.query_node,activeFreeText,aliases);
  }
  if(n.type==='SELECT_NODE') {
    const localFreeText=new Set(activeFreeText);
    for(const entry of n.cte_map?.map??[]) {
      for(const col of collectQueryFreeTextOutputs(entry.value,localFreeText)) {
        localFreeText.add(col);
      }
    }
    collectFromTableFreeTextAliases(n.from_table,localFreeText,localFreeText);
    const selectList=Array.isArray(n.select_list)?(n.select_list as Ast[]):[];
    while(collectSelectListFreeTextAliases(selectList,localFreeText)) {}
    for(let idx=0; idx<selectList.length; idx+=1) {
      const item=selectList[idx];
      if(!item || typeof item!=='object') continue;
      if(item.type==='STAR') {
        const starOut=new Set(localFreeText);
        const excludes=[
          ...(Array.isArray(item.exclude_list)?(item.exclude_list as unknown[]):[]),
          ...(Array.isArray(item.qualified_exclude_list)?(item.qualified_exclude_list as unknown[]):[]),
        ];
        for(const ex of excludes) {
          let exName='';
          if(typeof ex==='object'&&ex!==null) {
            const exObj=ex as Record<string,unknown>;
            const colNames=Array.isArray(exObj.column_names)?exObj.column_names:undefined;
            exName=String(
              exObj.column_name??exObj.column??(colNames && colNames.length>0 ? colNames[colNames.length-1] : '')??'',
            );
          } else {
            exName=String(ex??'');
          }
          if(exName) starOut.delete(exName.toLowerCase());
        }
        if(Array.isArray(item.rename_list)) {
          for(const ren of item.rename_list as Ast[]) {
            const rawKey=ren?.column_name??ren?.key;
            const oldCol=(typeof rawKey==='object'&&rawKey!==null
              ? String((rawKey as Record<string,unknown>).column_name??(rawKey as Record<string,unknown>).column??'')
              : String(rawKey??'')).toLowerCase();
            const newCol=String(ren?.new_name??ren?.value??'').toLowerCase();
            if(oldCol && newCol && localFreeText.has(oldCol)) {
              starOut.delete(oldCol);
              starOut.add(newCol);
            }
          }
        }
        if(Array.isArray(item.replace_list)) {
          for(const rep of item.replace_list as Ast[]) {
            const targetCol=String(rep?.key??rep?.column_name??'').toLowerCase();
            if(targetCol && findFreeTextColumnRef(rep?.value,localFreeText)) {
              starOut.add(targetCol);
            }
          }
        }
        for(const col of starOut) out.add(col);
        continue;
      }
      if(isSafeCountNode(item)) continue;
      if(!findFreeTextColumnRef(item,localFreeText)) continue;
      const posAlias=positionalAliases?.[idx];
      const explicitAlias=typeof item.alias==='string' && item.alias?item.alias:'';
      const rawCol=item.type==='COLUMN_REF' && Array.isArray(item.column_names) && item.column_names.length>0
        ? String(item.column_names[item.column_names.length-1]??'')
        : '';
      const outName=(posAlias && posAlias.length>0 ? posAlias : explicitAlias || rawCol).toLowerCase();
      if(outName) out.add(outName);
    }
    return out;
  }
  if(n.type==='SET_OPERATION_NODE') {
    const branches:unknown[]=[...(Array.isArray(n.children)?n.children:[]), n.left, n.right].filter(Boolean);
    for(const branch of branches) {
      for(const col of collectQueryFreeTextOutputs(branch,activeFreeText,positionalAliases)) {
        out.add(col);
      }
    }
    return out;
  }
  if(n.type==='RECURSIVE_CTE_NODE') {
    for(const branch of [n.left, n.right].filter(Boolean)) {
      for(const col of collectQueryFreeTextOutputs(branch,activeFreeText,positionalAliases)) {
        out.add(col);
      }
    }
  }
  return out;
}

function isSafeCountNode(item:unknown):boolean {
  if(!item || typeof item!=='object') return false;
  const n=item as Ast;
  return (n.type==='FUNCTION' || n.class==='FUNCTION') &&
    ['count','count_star'].includes(String(n.function_name??'').toLowerCase()) &&
    !n.filter &&
    (!n.order_bys || (Array.isArray(n.order_bys.orders) && n.order_bys.orders.length===0));
}

function getPositionalOrdinal(expr:unknown):number|undefined {
  if(!expr || typeof expr!=='object') return undefined;
  const n=expr as Ast;
  if(n.type!=='VALUE_CONSTANT') return undefined;
  const text=String(n.literal?.text??'');
  if(!/^\d+$/.test(text)) return undefined;
  const pos=Number(text);
  return Number.isInteger(pos) && pos>=1 ? pos : undefined;
}

export function validateAst(ast:Ast, options?:{freeTextColumns?:ReadonlySet<string>;maxOffset?:number}):void {
  const initialFreeText=new Set(
    Array.from(options?.freeTextColumns??[], c=>String(c).toLowerCase()).filter(Boolean),
  );
  function visit(value:unknown, inherited:Set<string>, inheritedFreeText:Set<string>, insideDerived=false):void {
    if(!value || typeof value!=='object') return;
    if(Array.isArray(value)) {for(const child of value) visit(child,inherited,inheritedFreeText,insideDerived);return;}
    const n=value as Ast;
    const ctes=new Set(inherited);
    const scopeFreeText=new Set(inheritedFreeText);
    // DuckDB may bind a self/forward reference to a physical table.
    // Validate each definition before making its name visible.
    for(const entry of n.cte_map?.map??[]) {
      const name=String(entry.key).toLowerCase();
      const definitionScope=new Set(ctes);
      definitionScope.delete(name);
      visit(entry.value,definitionScope,scopeFreeText,true);
      ctes.add(name);
      for(const col of collectQueryFreeTextOutputs(entry.value,scopeFreeText)) {
        scopeFreeText.add(col);
      }
    }
    if(n.type==='SELECT_NODE') {
      if(options?.maxOffset!==undefined && n.qualify!==null && n.qualify!==undefined) {
        reject('allowlist','QUALIFY clause is forbidden when maxOffset is enforced',{maxOffset:options.maxOffset});
      }
      if(n.from_table) collectFromTableFreeTextAliases(n.from_table,scopeFreeText,scopeFreeText);
      if(Array.isArray(n.select_list)) {
        while(collectSelectListFreeTextAliases(n.select_list as Ast[],scopeFreeText)) {}
      }
      if(scopeFreeText.size>0) {
        const selectList=Array.isArray(n.select_list)?(n.select_list as Ast[]):[];
        const hasStar=selectList.some(s=>s&&typeof s==='object'&&s.type==='STAR');
        for(const mod of (Array.isArray(n.modifiers)?n.modifiers:[]) as Ast[]) {
          if(mod?.type!=='ORDER_MODIFIER') continue;
          for(const ord of (Array.isArray(mod.orders)?mod.orders:[]) as Ast[]) {
            const ordHit=findFreeTextColumnRef(ord?.expression,scopeFreeText);
            if(ordHit) {
              reject('allowlist','ORDER BY is forbidden on free-text column',{column:ordHit});
            }
            const pos=getPositionalOrdinal(ord?.expression);
            if(pos!==undefined) {
              if(hasStar) {
                reject('allowlist','Positional ORDER BY ordinal is forbidden when free-text columns are selected with wildcard');
              }
              const targetItem=selectList[pos-1];
              if(targetItem && !isSafeCountNode(targetItem)) {
                const posHit=findFreeTextColumnRef(targetItem,scopeFreeText);
                if(posHit) reject('allowlist','Positional ORDER BY on free-text column is forbidden',{column:posHit});
              }
            }
          }
        }
        for(const gExpr of (Array.isArray(n.group_expressions)?n.group_expressions:[]) as Ast[]) {
          const grpHit=findFreeTextColumnRef(gExpr,scopeFreeText);
          if(grpHit) reject('allowlist','GROUP BY is forbidden on free-text column',{column:grpHit});
          const pos=getPositionalOrdinal(gExpr);
          if(pos!==undefined) {
            if(hasStar) reject('allowlist','Positional GROUP BY ordinal is forbidden with wildcard when free-text columns exist');
            const targetItem=selectList[pos-1];
            if(targetItem && !isSafeCountNode(targetItem)) {
              const posHit=findFreeTextColumnRef(targetItem,scopeFreeText);
              if(posHit) reject('allowlist','Positional GROUP BY on free-text column is forbidden',{column:posHit});
            }
          }
        }
        const havingHit=findFreeTextColumnRef(n.having,scopeFreeText);
        if(havingHit) reject('allowlist','HAVING is forbidden on free-text column',{column:havingHit});
        const qualifyHit=findFreeTextColumnRef(n.qualify,scopeFreeText);
        if(qualifyHit) reject('allowlist','QUALIFY is forbidden on free-text column',{column:qualifyHit});
      }
    }
    if(n.type==='SET_OPERATION_NODE' && scopeFreeText.size>0) {
      const setOutputs=collectQueryFreeTextOutputs(n,scopeFreeText);
      const ordHit=findFreeTextColumnRef(n.modifiers,scopeFreeText);
      if(setOutputs.size>0 || ordHit) {
        reject('allowlist','Set operations (UNION/INTERSECT/EXCEPT) are forbidden on free-text columns',{column:ordHit ?? [...setOutputs][0]});
      }
      for(const mod of (Array.isArray(n.modifiers)?n.modifiers:[]) as Ast[]) {
        if(mod?.type!=='ORDER_MODIFIER') continue;
        for(const ord of (Array.isArray(mod.orders)?mod.orders:[]) as Ast[]) {
          if(getPositionalOrdinal(ord?.expression)!==undefined) {
            const branches:unknown[]=[...(Array.isArray(n.children)?n.children:[]), n.left, n.right].filter(Boolean);
            if(branches.some(b=>collectQueryFreeTextOutputs(b,scopeFreeText).size>0)) {
              reject('allowlist','Positional ORDER BY on set operation with free-text column is forbidden');
            }
          }
        }
      }
    }
    if(n.type && !nodes.has(n.type)) reject('allowlist','Unsupported AST node',{type:n.type});
    if(options?.maxOffset!==undefined) {
      if(n.type && RANKING_WINDOW_TYPES.has(n.type)) {
        reject('allowlist','Row-numbering/ranking window functions are forbidden when maxOffset is enforced',{type:n.type,maxOffset:options.maxOffset});
      }
      if(insideDerived && (n.class==='WINDOW' || (typeof n.type==='string' && n.type.startsWith('WINDOW_')))) {
        reject('allowlist','Window functions inside derived subqueries or CTEs are forbidden when maxOffset is enforced',{type:n.type,maxOffset:options.maxOffset});
      }
    }
    if((n.type==='LIMIT_MODIFIER' || n.type==='LIMIT_PERCENT_MODIFIER') && options?.maxOffset!==undefined && n.offset!==null && n.offset!==undefined) {
      const offNode=n.offset as Ast;
      if(offNode.type!=='VALUE_CONSTANT') {
        reject('allowlist','Dynamic or expression OFFSET is forbidden when maxOffset is enforced',{maxOffset:options.maxOffset});
      }
      const rawOffset=String(offNode.literal?.text??'').trim();
      if(!/^\d+$/.test(rawOffset)) {
        reject('allowlist','Non-integer OFFSET is forbidden when maxOffset is enforced',{maxOffset:options.maxOffset});
      }
      const offsetVal=Number(rawOffset);
      if(!Number.isInteger(offsetVal) || offsetVal<0 || offsetVal>options.maxOffset) {
        reject('allowlist',`OFFSET exceeds maximum allowed depth (${options.maxOffset})`,{offset:offsetVal,maxOffset:options.maxOffset});
      }
    }
    if(n.type==='STAR' && n.columns && scopeFreeText.size>0) {
      reject('allowlist','Dynamic COLUMNS() selection is forbidden when free-text columns are present');
    }
    if(n.type==='OPERATOR_CAST' && scopeFreeText.size>0) {
      const castHit=findFreeTextColumnRef(n.child,scopeFreeText);
      if(castHit) reject('allowlist','CAST/TRY_CAST is forbidden on free-text column',{column:castHit});
    }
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
    if((n.class==='WINDOW' || (typeof n.type==='string' && n.type.startsWith('WINDOW_'))) && scopeFreeText.size>0) {
      const winHit=findFreeTextColumnRef([n.arguments,n.partitions,n.orders,n.arg_orders,n.filter_expr],scopeFreeText);
      if(winHit) {
        reject('allowlist','Window function is forbidden on free-text column',{function:n.function_name,column:winHit});
      }
    }
    // Scalar functions can also read files or invoke dynamic SQL; fail closed on unknown names.
    if((n.class==='FUNCTION' || n.type==='WINDOW_AGGREGATE') &&
      (n.catalog || n.schema || !functions.has(String(n.function_name).toLowerCase())))
      reject('allowlist','Function is not approved',{function:n.function_name});
    if((n.class==='FUNCTION' || n.type==='FUNCTION') && scopeFreeText.size>0) {
      const fnName=String(n.function_name??'').toLowerCase();
      const args=Array.isArray(n.arguments)?n.arguments:[];
      if(FREE_TEXT_SLICING_MUTATING_FNS.has(fnName) || (TWO_ARG_TRIM_FNS.has(fnName) && args.length>=2)) {
        const hitCol=findFreeTextColumnRef(args,scopeFreeText);
        if(hitCol) {
          reject('allowlist','String slicing/mutating function is forbidden on free-text column',{function:n.function_name,column:hitCol});
        }
      }
    }
    if((n.class==='COMPARISON' || (typeof n.type==='string' && n.type.startsWith('COMPARE_'))) && scopeFreeText.size>0) {
      const hitCol=findFreeTextColumnRef(n,scopeFreeText);
      if(hitCol) {
        const isEmptyCheck=
          (n.type==='COMPARE_EQUAL' || n.type==='COMPARE_NOTEQUAL') &&
          ((isEmptyStringLiteralNode(n.left) && !isEmptyStringLiteralNode(n.right)) ||
            (isEmptyStringLiteralNode(n.right) && !isEmptyStringLiteralNode(n.left)));
        if(!isEmptyCheck) {
          reject('allowlist','Comparison/pattern predicate is forbidden on free-text column',{operator:n.type,column:hitCol});
        }
      }
    }
    const childInsideDerived=insideDerived || n.type==='SUBQUERY' || n.type==='RECURSIVE_CTE_NODE';
    for(const [key,child] of Object.entries(n)) {
      if(key==='cte_map') continue;
      if(n.type==='RECURSIVE_CTE_NODE' && key==='right') {
        const recursiveScope=new Set(ctes);
        recursiveScope.add(String(n.cte_name).toLowerCase());
        visit(child,recursiveScope,scopeFreeText,childInsideDerived);
      } else visit(child,ctes,scopeFreeText,childInsideDerived);
    }
  }
  visit(ast,new Set(),initialFreeText,false);
}
