import fs from 'node:fs';
import path from 'node:path';
export function tokenize(text:string):string[] {
  const terms=text.toLowerCase().match(/[a-z0-9_]+|[\p{Script=Han}]+/gu)??[];
  return terms.flatMap(t=>/\p{Script=Han}/u.test(t)?t.length===1?[t]:Array.from({length:t.length-1},(_,i)=>t.slice(i,i+2)):[t]);
}
export function searchRunbooks(root:string,query:string,limit=5) {
  const paragraphs:{file:string;line:number;text:string;tokens:string[]}[]=[];
  function walk(dir:string) {
    for(const entry of fs.readdirSync(dir,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))) {
      const file=path.join(dir,entry.name);
      if(entry.isDirectory()) walk(file);
      else if(entry.isFile() && /\.(md|txt)$/i.test(entry.name)) {
        const lines=fs.readFileSync(file,'utf8').split(/\r?\n/);let start=0;
        for(let i=0;i<=lines.length;i++) if(i===lines.length || !lines[i].trim()) {const text=lines.slice(start,i).join('\n');if(text.trim()) paragraphs.push({file,line:start+1,text,tokens:tokenize(text)});start=i+1;}
      }
    }
  }
  walk(root);const terms=[...new Set(tokenize(query))],n=paragraphs.length,avg=paragraphs.reduce((s,p)=>s+p.tokens.length,0)/(n||1)||1;
  const df=new Map(terms.map(t=>[t,paragraphs.filter(p=>p.tokens.includes(t)).length]));
  return paragraphs.map(({tokens,...p})=>({...p,score:terms.reduce((score,t)=>{const f=tokens.filter(x=>x===t).length;return score+Math.log(1+(n-df.get(t)!+0.5)/(df.get(t)!+0.5))*f*2.2/(f+1.2*(0.25+0.75*tokens.length/avg));},0)})).filter(p=>p.score>0).sort((a,b)=>b.score-a.score || a.file.localeCompare(b.file) || a.line-b.line).slice(0,Math.max(0,limit));
}
