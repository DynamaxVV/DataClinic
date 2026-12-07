import { createHash } from 'node:crypto';
import { Type, type Static } from 'typebox';
export const CASE_STATUSES = ['DETECTED','TRIALED','AUTO_APPROVED','AWAITING_HUMAN','APPROVED','QUARANTINED','REJECTED','RULE_DRAFTED','ARCHIVED','COMPILED','STALE'] as const;
export const CaseStatus = Type.Enum(CASE_STATUSES);
export type CaseStatus = Static<typeof CaseStatus>;
export const ALLOWED_TRANSITIONS: Readonly<Record<CaseStatus, readonly CaseStatus[]>> = {
 DETECTED:['TRIALED','STALE'], TRIALED:['AUTO_APPROVED','AWAITING_HUMAN','STALE'],
 AWAITING_HUMAN:['APPROVED','QUARANTINED','REJECTED','STALE'], REJECTED:['RULE_DRAFTED','ARCHIVED','STALE'],
 RULE_DRAFTED:['ARCHIVED','AWAITING_HUMAN','STALE'], AUTO_APPROVED:['AWAITING_HUMAN','REJECTED','COMPILED','STALE'], APPROVED:['AWAITING_HUMAN','REJECTED','COMPILED','STALE'],
 QUARANTINED:['AWAITING_HUMAN','REJECTED','COMPILED','STALE'], ARCHIVED:[], COMPILED:[], STALE:[],
};
export const Sha256Schema = Type.String({pattern:'^[a-f0-9]{64}$'});
export const CaseVersionSchema = Type.String({pattern:'^sha256:[a-f0-9]{64}$'});
export const CaseSchema = Type.Object({
 caseId:Type.String({minLength:1}), sourceSha256:Sha256Schema, status:CaseStatus,
 findingId:Type.Optional(Type.String()), evidence:Type.Optional(Type.Array(Type.Unknown())),
 updatedAt:Type.String(), uiHints:Type.Optional(Type.Record(Type.String(),Type.Unknown())),
}, {additionalProperties:false});
export type Case = Static<typeof CaseSchema>;
/** Reject non-JSON data before schema validation, including cycles and executable getters. */
export function isJsonInput(value: unknown, ancestors = new Set<object>()): boolean {
 try {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value !== 'object' || ancestors.has(value)) return false;
  if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return false;
  if (Object.getOwnPropertySymbols(value).length) return false;
  ancestors.add(value);
  try {
   const descriptors = Object.getOwnPropertyDescriptors(value);
   const keys = Array.isArray(value)
     ? Object.keys(descriptors).filter((k) => k !== 'length')
     : Object.keys(descriptors);
   return keys.every(key => {
    const descriptor = descriptors[key];
    return descriptor !== undefined && 'value' in descriptor && isJsonInput(descriptor.value,ancestors);
   });
  } finally { ancestors.delete(value); }
 } catch { return false; }
}
/** Sort object keys; omit undefined object members as JSON does. Non-JSON arrays/cycles fail explicitly. */
export function canonicalJson(value: unknown): string {
 const ancestors = new Set<object>();
 function encode(item: unknown): string {
  if (item === null || typeof item !== 'object') {
   if (typeof item === 'number' && !Number.isFinite(item)) throw new TypeError('Not a JSON number');
   const json = JSON.stringify(item);
   if (json === undefined) throw new TypeError('Not a JSON value');
   return json;
  }
  if (ancestors.has(item)) throw new TypeError('Circular JSON value');
  ancestors.add(item);
  try {
   if (Array.isArray(item)) return '['+Array.from(item,encode).join(',')+']';
   const record=item as Record<string,unknown>;
   return '{'+Object.keys(record).sort().filter(k=>record[k]!==undefined).map(k=>JSON.stringify(k)+':'+encode(record[k])).join(',')+'}';
  } finally { ancestors.delete(item); }
 }
 return encode(value);
}
export function caseVersion(c: Record<string,unknown> | Case): string {
 const {updatedAt,uiHints,...content}=c;
 return 'sha256:'+createHash('sha256').update(canonicalJson(content)).digest('hex');
}
