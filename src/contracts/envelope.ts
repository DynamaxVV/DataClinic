import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { Type, type Static, type TSchema } from 'typebox';
import { Value } from 'typebox/value';
import { Sha256Schema, CaseVersionSchema, canonicalJson } from './case.js';
export const ERROR_CODES = ['SCHEMA_INVALID','SOURCE_HASH_DRIFT','STALE_CASE_VERSION','ILLEGAL_TRANSITION','CONSERVATION_VIOLATED','AMBIGUOUS_TIE','RESTRICTED_BY_PLAYBOOK','OUTBOUND_BLOCKED','QUERY_REJECTED','CAPABILITY_REQUIRED','CHAIN_BROKEN'] as const;
export const ErrorCode = Type.Enum(ERROR_CODES);
export type ErrorCode = Static<typeof ErrorCode>;
export const Principal = Type.Enum(['human-operator','agent-scanner','downstream-agent']);
export type Principal = Static<typeof Principal>;
export const AuditReceiptSchema = Type.Object({seq:Type.Integer({minimum:1}),entryHash:Sha256Schema},{additionalProperties:false});
export const EnvelopeSchema = <T extends TSchema>(data:T) => Type.Union([
 Type.Object({ok:Type.Literal(true),data,caseVersion:Type.Optional(CaseVersionSchema),audit:AuditReceiptSchema},{additionalProperties:false}),
 Type.Object({ok:Type.Literal(false),error:Type.Object({code:ErrorCode,message:Type.String(),detail:Type.Optional(Type.Unknown())},{additionalProperties:false}),audit:AuditReceiptSchema},{additionalProperties:false}),
]);
export type Envelope<T> = {ok:true;data:T;caseVersion?:string;audit:Static<typeof AuditReceiptSchema>} | {ok:false;error:{code:ErrorCode;message:string;detail?:unknown};audit:Static<typeof AuditReceiptSchema>};
export const AuditEntrySchema = Type.Object({seq:Type.Integer({minimum:1}),previousHash:Sha256Schema,entryHash:Sha256Schema,timestamp:Type.String(),principal:Principal,command:Type.String(),requestHash:Sha256Schema,ok:Type.Boolean(),errorCode:Type.Optional(ErrorCode),jti:Type.Optional(Type.String())},{additionalProperties:false});
export type AuditEntry = Static<typeof AuditEntrySchema>;
export class ContractError extends Error { constructor(readonly code:ErrorCode,message:string,readonly detail?:unknown){super(message);} }
export const CapabilityPayloadSchema = Type.Object({purpose:Type.Enum(['allow_expose','enforce_rule','force_commit']),caseId:Type.String({minLength:1}),sourceSha256:Sha256Schema,caseVersion:CaseVersionSchema,ruleId:Type.Optional(Type.String({minLength:1})),stage:Type.Optional(Type.String({minLength:1})),to:Type.Optional(Type.String({minLength:1})),column:Type.Optional(Type.String({minLength:1})),exp:Type.Integer(),jti:Type.String({minLength:1})},{additionalProperties:false});
export type CapabilityPayload = Static<typeof CapabilityPayloadSchema>;
export type CapabilityBinding = Pick<CapabilityPayload,'purpose'|'caseId'|'sourceSha256'|'caseVersion'|'ruleId'|'stage'|'to'|'column'>;
const REQUIRED_CAPABILITY_KEYS = ['purpose','caseId','sourceSha256','caseVersion'] as const;
const SCOPED_CAPABILITY_KEYS = ['ruleId','stage','to','column'] as const;
/** Authority belongs to a trusted CLI/Studio process, never request data. Keep the same authority for its session. */
export class CapabilityAuthority {
 private readonly consumed = new Set<string>();
 constructor(private readonly key:Buffer=randomBytes(32),private readonly now:()=>number=()=>Date.now()) {
  if(key.length<32) throw new Error('Capability key must contain at least 32 bytes');
 }
 issue(binding:CapabilityBinding, principal:Principal, ttlMs=60_000):string {
  if(principal!=='human-operator') throw new ContractError('CAPABILITY_REQUIRED','Only a human surface may issue capabilities');
  if(!Number.isFinite(ttlMs)||ttlMs<1_000||ttlMs>3_600_000) throw new ContractError('SCHEMA_INVALID','Capability TTL must be between 1000ms and 3600000ms');
  const cleanBinding:Record<string,unknown>={purpose:binding.purpose,caseId:binding.caseId,sourceSha256:binding.sourceSha256,caseVersion:binding.caseVersion};
  for(const k of SCOPED_CAPABILITY_KEYS){if(binding[k]!==undefined) cleanBinding[k]=binding[k];}
  const payload={...cleanBinding,exp:Math.floor((this.now()+ttlMs)/1000),jti:randomUUID()};
  if(!Value.Check(CapabilityPayloadSchema,payload)) throw new ContractError('SCHEMA_INVALID','Invalid capability binding');
  const encoded=Buffer.from(canonicalJson(payload)).toString('base64url');
  return `DC1.${encoded}.${this.mac(encoded).toString('base64url')}`;
 }
 restoreConsumed(jtis:readonly string[]):void {for(const jti of jtis)this.consumed.add(jti);}
 private mac(payload:string){return createHmac('sha256',this.key).update('DC1.'+payload).digest();}
 consume(token:string,binding:CapabilityBinding):CapabilityPayload {
  const fail=()=>new ContractError('CAPABILITY_REQUIRED','Invalid, expired, mismatched or consumed capability');
  const parts=token.split('.');
  if(parts.length!==3||parts[0]!=='DC1'||!parts.slice(1).every(p=>/^[A-Za-z0-9_-]+$/.test(p))) throw fail();
  const expected=this.mac(parts[1]), supplied=Buffer.from(parts[2],'base64url');
  if(supplied.length!==expected.length||!timingSafeEqual(supplied,expected)||supplied.toString('base64url')!==parts[2]) throw fail();
  let p:unknown; try {p=JSON.parse(Buffer.from(parts[1],'base64url').toString());}catch{throw fail();}
  if(!Value.Check(CapabilityPayloadSchema,p)) throw fail();
  const payload=p as CapabilityPayload;
  if(payload.exp<=Math.floor(this.now()/1000)||this.consumed.has(payload.jti)) throw fail();
  for(const k of REQUIRED_CAPABILITY_KEYS){if(payload[k]!==binding[k]) throw fail();}
  for(const k of SCOPED_CAPABILITY_KEYS){if((payload[k]!==undefined||binding[k]!==undefined)&&payload[k]!==binding[k]) throw fail();}
  this.consumed.add(payload.jti); return payload;
 }
}
