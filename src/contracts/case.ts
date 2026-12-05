import { createHash } from 'node:crypto';
import { Type, type Static } from 'typebox';
export const CASE_STATUSES = ['DETECTED','TRIALED','AUTO_APPROVED','AWAITING_HUMAN','APPROVED','QUARANTINED','REJECTED','RULE_DRAFTED','ARCHIVED','COMPILED','STALE'] as const;
export const CaseStatus = Type.Enum(CASE_STATUSES);
export type CaseStatus = Static<typeof CaseStatus>;
export const ALLOWED_TRANSITIONS: Readonly<Record<CaseStatus, readonly CaseStatus[]>> = {
 DETECTED:['TRIALED','STALE'], TRIALED:['AUTO_APPROVED','AWAITING_HUMAN','STALE'],
 AWAITING_HUMAN:['APPROVED','QUARANTINED','REJECTED','STALE'], REJECTED:['RULE_DRAFTED','ARCHIVED','STALE'],
 RULE_DRAFTED:['ARCHIVED','STALE'], AUTO_APPROVED:['COMPILED','STALE'], APPROVED:['COMPILED','STALE'],
 QUARANTINED:['COMPILED','STALE'], ARCHIVED:[], COMPILED:[], STALE:[],
};
export const Sha256Schema = Type.String({pattern:'^[a-f0-9]{64}$'});
export const CaseVersionSchema = Type.String({pattern:'^sha256:[a-f0-9]{64}$'});
export const CaseSchema = Type.Object({
 caseId:Type.String({minLength:1}), sourceSha256:Sha256Schema, status:CaseStatus,
 findingId:Type.Optional(Type.String()), evidence:Type.Optional(Type.Array(Type.Unknown())),
 updatedAt:Type.String(), uiHints:Type.Optional(Type.Record(Type.String(),Type.Unknown())),
}, {additionalProperties:false});
export type Case = Static<typeof CaseSchema>;
/** Canonical JSON: recursively sort object keys; preserve array order. */
export function canonicalJson(value: unknown): string {
 if (value === null || typeof value !== 'object') {
  const json = JSON.stringify(value);
  if (json === undefined) throw new TypeError('Not a JSON value');
  return json;
 }
 if (Array.isArray(value)) return '['+value.map(canonicalJson).join(',')+']';
 const record = value as Record<string,unknown>;
 return '{'+Object.keys(record).sort().filter(k=>record[k]!==undefined).map(k=>JSON.stringify(k)+':'+canonicalJson(record[k])).join(',')+'}';
}
export function caseVersion(c: Record<string,unknown> | Case): string {
 const {updatedAt,uiHints,...content}=c;
 return 'sha256:'+createHash('sha256').update(canonicalJson(content)).digest('hex');
}
