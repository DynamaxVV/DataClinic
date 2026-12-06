import {Type,type Static} from 'typebox';
export const PiiKind=Type.Enum(['PHONE','EMAIL','ID_CARD','BANK_CARD','NAME','ADDRESS','ACCOUNT']);
export type PiiKind=Static<typeof PiiKind>;
export const PrivacyDecision=Type.Enum(['force_exclude','pseudonymize','mask_partial','allow_expose']);
export type PrivacyDecision=Static<typeof PrivacyDecision>;
export const PlaceholderSchema=Type.String({pattern:'^\\{\\{(?:PHONE|EMAIL|ID_CARD|BANK_CARD|NAME|ADDRESS|ACCOUNT)_[a-z2-7]{8}\\}\\}$'});
export const DetectionSchema=Type.Object({kind:PiiKind,by:Type.Enum(['column-rules','value-rules','known-values','ner']),column:Type.String(),start:Type.Integer({minimum:0}),end:Type.Integer({minimum:0}),confidence:Type.Number({minimum:0,maximum:1}),placeholder:Type.Optional(PlaceholderSchema)},{additionalProperties:false});
export type Detection=Static<typeof DetectionSchema>;
