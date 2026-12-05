/** Validate JSON object keys before JSON.parse can silently discard duplicates.
 * JSON.parse still owns scalar/number/escape validation. */
export function parseUniqueJson(text:string):unknown {
  let pos=0;
  const whitespace=()=>{while(/\s/.test(text[pos]??'') && pos<text.length) pos++;};
  function string():string {
    const start=pos++;
    while(pos<text.length) {
      const c=text[pos++];
      if(c==='\\') {pos++;continue;}
      if(c==='"') return JSON.parse(text.slice(start,pos));
    }
    throw new Error('Unterminated JSON string');
  }
  function value():void {
    whitespace();
    if(text[pos]==='{') {
      pos++;whitespace();
      const keys=new Set<string>();
      if(text[pos]==='}') {pos++;return;}
      while(pos<text.length) {
        whitespace();
        if(text[pos]!=='"') throw new Error('Expected JSON object key');
        const key=string();
        if(keys.has(key)) throw new Error('Duplicate JSON key: '+key);
        keys.add(key);whitespace();
        if(text[pos++]!==':') throw new Error('Expected JSON colon');
        value();whitespace();
        if(text[pos]==='}') {pos++;return;}
        if(text[pos++]!==',') throw new Error('Expected JSON comma');
      }
      throw new Error('Unterminated JSON object');
    }
    if(text[pos]==='[') {
      pos++;whitespace();
      if(text[pos]===']') {pos++;return;}
      while(pos<text.length) {
        value();whitespace();
        if(text[pos]===']') {pos++;return;}
        if(text[pos++]!==',') throw new Error('Expected JSON array comma');
      }
      throw new Error('Unterminated JSON array');
    }
    if(text[pos]==='"') {string();return;}
    const start=pos;
    while(pos<text.length && !/[\s,}\]]/.test(text[pos])) pos++;
    JSON.parse(text.slice(start,pos));
  }
  value();whitespace();
  if(pos!==text.length) throw new Error('Unexpected trailing JSON content');
  return JSON.parse(text);
}
