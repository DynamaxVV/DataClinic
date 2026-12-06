import {Type,type Static} from 'typebox';
import {PrivacyDecision} from './privacy.js';
export const RuleStage=Type.Enum(['draft','backtested','canary','enforced','archived']);
export type RuleStage=Static<typeof RuleStage>;
const nonEmpty=Type.String({minLength:1});
const base={id:nonEmpty,enabled:Type.Boolean(),createdAt:Type.String(),rationale:Type.String(),sourceCaseId:Type.String(),stage:RuleStage,backtestSummary:Type.Optional(Type.Object({passed:Type.Integer({minimum:0}),failed:Type.Integer({minimum:0}),contradictions:Type.Integer({minimum:0})},{additionalProperties:false}))};
export const ClinicRuleSchema=Type.Union([
 Type.Object({...base,type:Type.Literal('sentinel_override'),column:nonEmpty,excludeTokens:Type.Optional(Type.Array(Type.String())),includeTokens:Type.Optional(Type.Array(Type.String()))},{additionalProperties:false}),
 Type.Object({...base,type:Type.Literal('numeric_guard'),column:nonEmpty,min:Type.Optional(Type.Number()),max:Type.Optional(Type.Number()),disallowZero:Type.Optional(Type.Boolean()),disallowSciNotation:Type.Optional(Type.Boolean()),action:Type.Enum(['quarantine','hold_for_human'])},{additionalProperties:false}),
 Type.Object({...base,type:Type.Literal('column_privacy_policy'),column:nonEmpty,decision:PrivacyDecision},{additionalProperties:false}),
 Type.Object({...base,type:Type.Literal('conflict_routing_policy'),findingPattern:nonEmpty,route:Type.Enum(['quarantine','hold_for_human','deduplicate_exact','skip'])},{additionalProperties:false}),
 Type.Object({...base,type:Type.Literal('metric_mix_guard'),valueColumn:nonEmpty,dimensionColumn:nonEmpty,dimensionColumns:Type.Optional(Type.Array(nonEmpty,{minItems:1})),requireFilterOnAggregate:Type.Boolean()},{additionalProperties:false}),
]);
export type ClinicRule=Static<typeof ClinicRuleSchema>;
