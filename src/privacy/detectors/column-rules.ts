import type { Detection, PiiKind } from '../../contracts/privacy.js';
export const nonPiiColumn = /订单|证书|编号|流水|金额|数量|哈希|hash|order|amount|certificate/i;
export function validPhone(s: string): boolean { return /^1(?:3\d|4[5-9]|5[0-35-9]|6[2567]|7[0-8]|8\d|9[0-35-9])\d{8}$/.test(s); }
export function validIdCard(s: string): boolean {
  if (!/^[1-9]\d{5}(19|20)\d{2}(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])\d{3}[\dXx]$/.test(s)) return false;
  const y=+s.slice(6,10), m=+s.slice(10,12), d=+s.slice(12,14), date=new Date(Date.UTC(y,m-1,d));
  if(date.getUTCFullYear()!==y || date.getUTCMonth()!==m-1 || date.getUTCDate()!==d) return false;
  const weights=[7,9,10,5,8,4,2,1,6,3,7,9,10,5,8,4,2];
  return '10X98765432'[[...s.slice(0,17)].reduce((n,c,i)=>n+(+c)*weights[i],0)%11]===s[17].toUpperCase();
}
export function validBankCard(s:string):boolean {
  s=s.replace(/ /g,''); if(!/^\d{16,19}$/.test(s)||/^0+$/.test(s)) return false;
  return [...s].reverse().reduce((sum,c,i)=>{let n=+c;if(i%2){n*=2;if(n>9)n-=9;}return sum+n;},0)%10===0;
}
export function columnKind(column:string):PiiKind|undefined {
  if(nonPiiColumn.test(column)) return;
  if(/身份证|id_?card/i.test(column)) return 'ID_CARD';
  if(/银行卡|银行账号|bank/i.test(column)) return 'BANK_CARD';
  if(/电话|手机|固话|座机|phone|mobile|tel/i.test(column)) return 'PHONE';
  if(/邮箱|email/i.test(column)) return 'EMAIL';
  if(/姓名|联系人|负责人|法定代表人|^name$/i.test(column)) return 'NAME';
  if(/住址|联系地址|详细地址|address/i.test(column)) return 'ADDRESS';
  if(/账号|account/i.test(column)) return 'ACCOUNT';
}
export function columnRules(text:string,column:string):Detection[] {
  const kind=columnKind(column); if(!kind||!text.trim()||/^\{\{[A-Z_]+_[a-z2-7]{8}\}\}$/.test(text))return [];
  const v=text.trim();
  if(kind==='PHONE'&&!validPhone(v)&&!/^0\d{2,3}-?\d{7,8}$/.test(v))return [];
  if(kind==='ID_CARD'&&!validIdCard(v))return [];
  if(kind==='BANK_CARD'&&!validBankCard(v))return [];
  if(kind==='EMAIL'&&!/^[\w.+%-]+@[\w.-]+\.[A-Za-z]{2,}$/.test(v))return [];
  const start=text.indexOf(v);return [{kind,by:'column-rules',column,start,end:start+v.length,confidence:1}];
}
