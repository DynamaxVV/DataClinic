import fs from 'node:fs';
import path from 'node:path';
import {ContractError} from '../contracts/envelope.js';
const compare=(a:string,b:string)=>a<b?-1:a>b?1:0;
export function tokenize(text:string):string[] {
  const terms=text.toLowerCase().match(/[a-z0-9_]+|[\p{Script=Han}]+/gu)??[];
  return terms.flatMap(t=>{
    if(!/\p{Script=Han}/u.test(t)) return [t];
    const chars=[...t];
    return [...chars,...Array.from({length:Math.max(0,chars.length-1)},(_,i)=>chars[i]+chars[i+1])];
  });
}
export interface RunbookLimits {maxDepth?:number;maxFiles?:number;maxFileBytes?:number;maxTotalBytes?:number}
export function searchRunbooks(root:string,query:string,limit=5,options:RunbookLimits={}) {
  const bounds={maxDepth:8,maxFiles:1000,maxFileBytes:1024*1024,maxTotalBytes:8*1024*1024,...options};
  if(Object.values(bounds).some(n=>!Number.isSafeInteger(n)||n<0)) throw new ContractError('SCHEMA_INVALID','Invalid runbook limits');
  const normalizedRoot=path.resolve(root);
  const rootStat=fs.lstatSync(normalizedRoot);
  if(rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new ContractError('SCHEMA_INVALID','Runbook root must be a real directory');
  const rootReal=fs.realpathSync(normalizedRoot);
  const inside=(file:string)=>{const relative=path.relative(rootReal,fs.realpathSync(file));return relative==='' || (!relative.startsWith('..'+path.sep) && relative!=='..' && !path.isAbsolute(relative));};
  const paragraphs:{file:string;line:number;text:string;tokens:string[]}[]=[];
  let files=0,bytes=0;
  function walk(dir:string,depth=0) {
    if(depth>bounds.maxDepth || !inside(dir) || fs.lstatSync(dir).isSymbolicLink()) return;
    for(const entry of fs.readdirSync(dir,{withFileTypes:true}).sort((a,b)=>compare(a.name,b.name))) {
      if(files>=bounds.maxFiles || bytes>=bounds.maxTotalBytes) return;
      if(entry.name==='.git' || entry.name==='node_modules') continue;
      const file=path.join(dir,entry.name);
      if(entry.isSymbolicLink() || !inside(file)) continue;
      if(entry.isDirectory()) walk(file,depth+1);
      else if(entry.isFile() && /\.(md|txt)$/i.test(entry.name)) {
        const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
        let text:string;
        try {
          const stat=fs.fstatSync(fd),remaining=bounds.maxTotalBytes-bytes;
          if(!stat.isFile() || stat.size>bounds.maxFileBytes || stat.size>remaining || !inside(file)) continue;
          const buffer=Buffer.alloc(Math.min(stat.size+1,bounds.maxFileBytes+1,remaining+1)),n=fs.readSync(fd,buffer,0,buffer.length,0);
          if(n>bounds.maxFileBytes || n>remaining) continue;
          files++;bytes+=n;text=buffer.subarray(0,n).toString('utf8');
        } finally {fs.closeSync(fd);}
        const lines=text.split(/\r?\n/);let start=0;
        for(let i=0;i<=lines.length;i++) if(i===lines.length || !lines[i].trim()) {const text=lines.slice(start,i).join('\n');if(text.trim()) paragraphs.push({file:path.relative(rootReal,file),line:start+1,text,tokens:tokenize(text)});start=i+1;}
      }
    }
  }
  walk(rootReal);const terms=[...new Set(tokenize(query))],n=paragraphs.length,avg=paragraphs.reduce((s,p)=>s+p.tokens.length,0)/(n||1)||1;
  const df=new Map(terms.map(t=>[t,paragraphs.filter(p=>p.tokens.includes(t)).length]));
  return paragraphs.map(({tokens,...p})=>({...p,score:terms.reduce((score,t)=>{const f=tokens.filter(x=>x===t).length;return score+Math.log(1+(n-df.get(t)!+0.5)/(df.get(t)!+0.5))*f*2.2/(f+1.2*(0.25+0.75*tokens.length/avg));},0)})).filter(p=>p.score>0).sort((a,b)=>b.score-a.score || compare(a.file,b.file) || a.line-b.line).slice(0,Math.max(0,limit));
}
