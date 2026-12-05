import {createHash} from 'node:crypto';
import {readFile,mkdir,writeFile,rename,rm} from 'node:fs/promises';
import {join,basename} from 'node:path';
// Source: yetone/magpie internal/pii/astrlink.go; upstream QuantumNous/astrlink-guard v0.1.3.
export const ASTRLINK_MANIFEST={repository:'QuantumNous/astrlink-guard',license:'Apache-2.0',revision:'7216b6a3b897ef903d4b1ba367ae6fb95b0fa5e4',files:[
 {path:'int8/model_int8.onnx',size:330781,sha256:'0a070d3113615e33ba3b84d6bd486f663a377c04c4b056e7381732179f51832a'},
 {path:'int8/model_int8.onnx_data',size:37124608,sha256:'0ba34216ceead01e0ae2dfd8e46d52b67e7aee80b04f722d9b758613a91c0067'},
 {path:'int8/tokenizer.json',size:1502881,sha256:'0cf3b235ef125658015a6c8026a5fe6f28088bf825101a990ec18a10200feef4'},
]} as const;
export type ModelManifest={repository:string;revision:string;files:readonly {path:string;size:number;sha256:string}[]};
function check(data:Buffer,file:ModelManifest['files'][number]):void {if(data.length!==file.size||createHash('sha256').update(data).digest('hex')!==file.sha256)throw new Error('Local NER model integrity check failed');}
export async function verifyAstrLinkModel(dir:string,manifest:ModelManifest=ASTRLINK_MANIFEST):Promise<void>{for(const f of manifest.files)check(await readFile(join(dir,basename(f.path))),f);}
/** Explicit models-pull operation only. Runtime never calls this function. */
export async function pullAstrLinkModel(dir:string,options:{mode:'offline'|'online';fetcher?:typeof fetch;manifest?:ModelManifest}):Promise<void>{
 if(options.mode==='offline')throw new Error('offline mode forbids model downloads; install verified model files before running');
 const manifest=options.manifest??ASTRLINK_MANIFEST;
 await mkdir(dir,{recursive:true});
 for(const f of manifest.files){
  const response=await (options.fetcher??fetch)(`https://huggingface.co/${manifest.repository}/resolve/${manifest.revision}/${f.path}`);
  if(!response.ok)throw new Error('Local NER model download failed');
  const data=Buffer.from(await response.arrayBuffer());check(data,f);
  const path=join(dir,basename(f.path)),tmp=path+'.'+crypto.randomUUID()+'.tmp';
  try{await writeFile(tmp,data,{mode:0o600,flag:'wx'});await rename(tmp,path);}finally{await rm(tmp,{force:true});}
 }
 await verifyAstrLinkModel(dir,manifest);
}
