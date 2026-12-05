import {Type,type Static} from 'typebox';
import {CaseSchema} from './case.js';
import {AuditEntrySchema} from './envelope.js';
export const AuditChainSchema=Type.Object({schema:Type.Literal('dataclinic.audit-chain/v1'),entries:Type.Array(AuditEntrySchema)},{additionalProperties:false});
export const ReplaySchema=Type.Object({schema:Type.Literal('dataclinic.replay/v1'),cases:Type.Array(CaseSchema),auditChain:AuditChainSchema,conservation:Type.Object({raw:Type.Integer({minimum:0}),clean:Type.Integer({minimum:0}),quarantined:Type.Integer({minimum:0}),deduplicated:Type.Integer({minimum:0})},{additionalProperties:false}),excludedColumns:Type.Array(Type.String()),meteringSummary:Type.Record(Type.String(),Type.Number())},{additionalProperties:false});
export type Replay=Static<typeof ReplaySchema>;
export type AuditChain=Static<typeof AuditChainSchema>;
