import type { Detection, PiiKind } from '../../contracts/privacy.js';
import {nonPiiColumn,validPhone,validIdCard,validBankCard} from './column-rules.js';
export interface ValueRule {kind:PiiKind; re:RegExp; markers:string[]; back:number; ahead:number; bound?:boolean; ok?:(value:string)=>boolean; at?:(text:string,start:number,end:number)=>boolean}
export const quantityUnits=/^\s*(?:位|条|元|万元|人|次|户|bytes|kb|mb|个|件|%)/i;
function contextOK(t:string,s:number,e:number):boolean {
 return !/(?:订单号?|证书号?|编号|单号|流水号|工单|金额|order|trace|req|id|no\.|#)[\s:："=]*$/i.test(t.slice(Math.max(0,s-24),s)) && !quantityUnits.test(t.slice(e)) && t[s-1]!=='/';
}
export const defaultValueRules:ValueRule[]=[
 {kind:'EMAIL',re:/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,markers:['@'],back:128,ahead:256,bound:true},
 {kind:'PHONE',re:/1\d{10}/g,markers:['1'],back:0,ahead:11,bound:true,ok:validPhone,at:contextOK},
 {kind:'ID_CARD',re:/[1-9]\d{16}[\dXx]/g,markers:['19','20'],back:6,ahead:18,bound:true,ok:validIdCard,at:contextOK},
 {kind:'BANK_CARD',re:/\d(?: ?\d){15,18}/g,markers:['银行卡','银行账号','bank','card'],back:0,ahead:80,bound:true,ok:validBankCard,at:contextOK},
 {kind:'PHONE',re:/0\d{2,3}-?\d{7,8}/g,markers:['0'],back:0,ahead:13,bound:true,at:contextOK},
];
export function valueRules(text:string,column='',rules=defaultValueRules):Detection[] {
 const out:Detection[]=[], seen=new Set<string>();
 for(const rule of rules){
  if(nonPiiColumn.test(column)&&rule.kind!=='EMAIL')continue;
  for(const marker of rule.markers){
   let at=text.toLowerCase().indexOf(marker.toLowerCase());
   while(at>=0){
    const lo=Math.max(0,at-rule.back), hi=Math.min(text.length,at+marker.length+rule.ahead);
    const re=new RegExp(rule.re.source,rule.re.flags.replace(/[gy]/g,'')+'g');
    for(const m of text.slice(lo,hi).matchAll(re)){
     const start=lo+m.index!,end=start+m[0].length, key=`${rule.kind}:${start}:${end}`;
     if(!m[0]||seen.has(key))continue;
     if(rule.bound&&(/[A-Za-z0-9_]/.test(text[start-1]??'')||/[A-Za-z0-9_]/.test(text[end]??'')))continue;
     if(rule.ok&&!rule.ok(m[0])||rule.at&&!rule.at(text,start,end))continue;
     seen.add(key);out.push({kind:rule.kind,by:'value-rules',column,start,end,confidence:1});
    }
    at=text.toLowerCase().indexOf(marker.toLowerCase(),at+marker.length);
   }
  }
 }
 return out;
}
