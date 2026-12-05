import type {Detection,PiiKind} from '../../contracts/privacy.js';
/** Run-scoped memory only. Never persist this registry. */
export class KnownValues {
 private readonly values=new Map<string,PiiKind>();
 add(value:string,kind:PiiKind):void {if(Buffer.byteLength(value,'utf8')>=8)this.values.set(value,kind);}
 detect(text:string,column=''):Detection[]{
  const out:Detection[]=[];
  for(const [value,kind] of this.values){let start=text.indexOf(value);while(start>=0){out.push({kind,by:'known-values',column,start,end:start+value.length,confidence:1});start=text.indexOf(value,start+1);}}
  return out;
 }
}
