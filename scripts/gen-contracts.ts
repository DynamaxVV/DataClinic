import fs from 'node:fs';
import {Type} from 'typebox';
import * as contracts from '../src/contracts/index.js';
import {CommandInputs,CommandDataSchemas,EnvelopeSchema,PRINCIPAL_ALLOWED_COMMANDS,REPAIR_PROMISES} from '../src/contracts/index.js';
const lines=['# DataClinic 统一契约','','由 `npm run contracts:gen` 生成，请勿手工编辑。S0 仅安装 scan、compile 及已打开闸门的只读查询 handler；其他命令声明契约，等待后续阶段实现。完整乐观锁持久化、残差证明、规则执行、独立验真及回放导出不在 S0 实现。','','## 权限','','```json',JSON.stringify(PRINCIPAL_ALLOWED_COMMANDS,null,2),'```','','## 算子承诺','','承诺是后续试算器需验证的元数据，不代表 S0 已执行残差证明。','','```json',JSON.stringify(REPAIR_PROMISES,null,2),'```'];
lines.splice(4,0,'## 统一信封','','```json',JSON.stringify(EnvelopeSchema(Type.Unknown()),null,2),'```','');
for(const [name,schema] of Object.entries(contracts)) {
 if(name==='CommandSchema') continue;
 if(schema&&typeof schema==='object'&&('type' in schema||'anyOf' in schema||'enum' in schema)) lines.push('',`## ${name}`,'','```json',JSON.stringify(schema,null,2),'```');
}
for(const [name,schema] of Object.entries(CommandInputs)) lines.push('',`## Command: ${name}`,'','### 输入','','```json',JSON.stringify(schema,null,2),'```','','### 输出','','```json',JSON.stringify(CommandDataSchemas[name as keyof typeof CommandDataSchemas],null,2),'```');
lines.push('','## 状态迁移白名单','','```json',JSON.stringify(contracts.ALLOWED_TRANSITIONS,null,2),'```');
const result=lines.join('\n')+'\n';
const target=new URL('../docs/contracts.md',import.meta.url);
if(process.argv.includes('--check')) {
 if(!fs.existsSync(target)||fs.readFileSync(target,'utf8')!==result){console.error('docs/contracts.md differs; run npm run contracts:gen');process.exitCode=1;}
 else console.log('docs/contracts.md is up to date');
}else{fs.writeFileSync(target,result);console.log('Generated docs/contracts.md');}
