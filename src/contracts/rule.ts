import {Type,type Static} from 'typebox';
import {PrivacyDecision} from './privacy.js';
export const RuleStage=Type.Enum(['draft','backtested','canary','enforced','archived']);
export type RuleStage=Static<typeof RuleStage>;
const base={id:Type.String({minLength:1}),enabled:Type.Boolean(),createdAt:Type.String(),rationale:Type.String(),sourceCaseId:Type.String(),stage:RuleStage,backtestSummary:Type.Optional(Type.Object({passed:Type.Integer({minimum:0}),failed:Type.Integer({minimum:0}),contradictions:Type.Integer({minimum:0})},{additionalProperties:false}))};
export const ClinicRuleSchema=Type.Union([
 Type.Object({...base,type:Type.Literal('sentinel_override'),column:Type.String(),excludeTokens:Type.Optional(Type.Array(Type.String())),includeTokens:Type.Optional(Type.Array(Type.String()))},{additionalProperties:false}),
 Type.Object({...base,type:Type.Literal('numeric_guard'),column:Type.String(),min:Type.Optional(Type.Number()),max:Type.Optional(Type.Number()),disallowZero:Type.Optional(Type.Boolean()),disallowSciNotation:Type.Optional(Type.Boolean()),action:Type.Enum(['quarantine','hold_for_human'])},{additionalProperties:false}),
 Type.Object({...base,type:Type.Literal('column_privacy_policy'),column:Type.String(),decision:PrivacyDecision},{additionalProperties:false}),
 Type.Object({...base,type:Type.Literal('conflict_routing_policy'),findingPattern:Type.String(),route:Type.Enum(['quarantine','hold_for_human','deduplicate_exact','skip'])},{additionalProperties:false}),
 Type.Object({...base,type:Type.Literal('metric_mix_guard'),valueColumn:Type.String(),dimensionColumn:Type.String(),requireFilterOnAggregate:Type.Boolean()},{additionalProperties:false}),
]);
export type ClinicRule=Static<typeof ClinicRuleSchema>;
