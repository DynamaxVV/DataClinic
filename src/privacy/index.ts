import type {Detection} from '../contracts/privacy.js';
import {columnRules} from './detectors/column-rules.js';
import {valueRules} from './detectors/value-rules.js';
import {KnownValues} from './detectors/known-values.js';
import {ner} from './detectors/ner.js';
import type {LocalNerBackend} from './ner/runtime.js';
import {mergeSpans} from './merge.js';
export class PrivacyChain {
 readonly known=new KnownValues();
 constructor(private readonly backend?:LocalNerBackend){}
 async detect(text:string,column='',freeText=false):Promise<Detection[]>{
  const initial=[...columnRules(text,column),...valueRules(text,column),...await ner(text,column,freeText,this.backend)];
  for(const s of initial)this.known.add(text.slice(s.start,s.end),s.kind);
  return mergeSpans([...initial,...this.known.detect(text,column)]);
 }
}
export * from './detectors/column-rules.js';
export * from './detectors/value-rules.js';
export * from './detectors/known-values.js';
export * from './detectors/ner.js';
export * from './merge.js';
export * from './pseudonym.js';
export * from './outbound.js';
export * from './ner/manifest.js';
export * from './ner/runtime.js';
export * from './ner/cache.js';
