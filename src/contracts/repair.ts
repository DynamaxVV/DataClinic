import {Type, type Static} from 'typebox';
export const RiskTier = Type.Union([Type.Literal('auto'),Type.Literal('escalate')]);
export type RiskTier = Static<typeof RiskTier>;
const base={findingId:Type.String({minLength:1}),reason:Type.String({minLength:1})};
const selector=Type.Object({sql:Type.String({minLength:1})},{additionalProperties:false});
export const RepairOpSchema=Type.Union([
 Type.Object({...base,op:Type.Literal('DropRedundantColumns'),columns:Type.Array(Type.String(),{minItems:1})},{additionalProperties:false}),
 Type.Object({...base,op:Type.Literal('NormalizeColumnFormat'),column:Type.String(),rule:Type.Enum(['strip_dot_zero','trim_whitespace','sentinel_to_null']),sentinelValues:Type.Optional(Type.Array(Type.String())),excludeSentinels:Type.Optional(Type.Array(Type.String()))},{additionalProperties:false}),
 Type.Object({...base,op:Type.Literal('MapDictionaryValue'),column:Type.String(),mapping:Type.Record(Type.String(),Type.Union([Type.String(),Type.Null()])),whereSql:Type.Optional(Type.String())},{additionalProperties:false}),
 Type.Object({...base,op:Type.Literal('QuarantineRows'),conflictKind:Type.String(),selector},{additionalProperties:false}),
 Type.Object({...base,op:Type.Literal('DeduplicateExactRows'),columns:Type.Array(Type.String(),{minItems:1})},{additionalProperties:false}),
]);
export type RepairOp=Static<typeof RepairOpSchema>;
export const REPAIR_PROMISES = {
 DropRedundantColumns:{risk:'auto',conservation:['only_empty_or_sentinel_columns']},
 NormalizeColumnFormat:{risk:'auto',conservation:['numeric_equality_or_trimmed_equality_or_only_sentinel_changes']},
 DeduplicateExactRows:{risk:'auto',conservation:['content_hash_set','removed_equals_duplicate_count']},
 QuarantineRows:{risk:'auto',conservation:['raw_equals_clean_plus_quarantine']},
 MapDictionaryValue:{risk:'escalate',conservation:[]},
} as const satisfies Record<RepairOp['op'],{risk:RiskTier;conservation:readonly string[]}>;
