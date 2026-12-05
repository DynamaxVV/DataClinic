import {Type,type Static} from 'typebox';
export const RuleStage=Type.Enum(['draft','backtested','canary','enforced','archived']);
export type RuleStage=Static<typeof RuleStage>;
const base={id:Type.String({minLength:1}),enabled:Type.Boolean(),createdAt:Type.String(),rationale:Type.String(),sourceCaseId:Type.String(),stage:RuleStage,backtestSummary:Type.Optional(Type.Object({passed:Type.Integer({minimum:0}),failed:Type.Integer({minimum:0}),contradictions:Type.Integer({minimum:0})},{additionalProperties:false}))};
export const ClinicRuleSchema=Type.Union([
 Type.Object({...base,type:Type.Literal('sentinel_override'),column:Type.String(),excludeTokens:Type.Optional(Type.Array(Type.String())),includeTokens:Type.Optional(Type.Array(Type.String()))},{additionalProperties:false}),
 Type.Object({...base,type:Type.Literal('regex_format_lock'),column:Type.String(),pattern:Type.String()},{additionalProperties:false}),
 Type.Object({...base,type:Type.Literal('range_bound'),column:Type.String(),min:Type.Optional(Type.Number()),max:Type.Optional(Type.Number())},{additionalProperties:false}),
 Type.Object({...base,type:Type.Literal('cross_col_invariant'),leftColumn:Type.String(),operator:Type.Enum(['eq','ne','lt','lte','gt','gte']),rightColumn:Type.String()},{additionalProperties:false}),
 Type.Object({...base,type:Type.Literal('metric_mix_guard'),valueColumn:Type.String(),dimensionColumn:Type.String(),requireFilterOnAggregate:Type.Boolean()},{additionalProperties:false}),
]);
export type ClinicRule=Static<typeof ClinicRuleSchema>;
