import {Type,type Static} from 'typebox';
import {CaseVersionSchema,Sha256Schema,CaseStatus,CaseSchema} from './case.js';
import {PrivacyDecision} from './privacy.js';
import {RuleStage} from './rule.js';
import {EnvelopeSchema,type Principal} from './envelope.js';
const text=Type.String({minLength:1});
const scalar=Type.Union([Type.String(),Type.Number(),Type.Boolean()]);
const limit=Type.Optional(Type.Integer({minimum:1,maximum:50}));
const lock={caseId:text,sourceSha256:Sha256Schema,caseVersion:CaseVersionSchema};
const capability={capabilityToken:Type.Optional(text)};
const ingest={sourcePath:text,args:Type.Optional(Type.Array(Type.String()))};
export const CommandInputs={
 scan:Type.Object(ingest,{additionalProperties:false}),
 decide:Type.Object({...lock,to:CaseStatus,reason:Type.Optional(text),privacyDecision:Type.Optional(PrivacyDecision),...capability},{additionalProperties:false}),
 distill:Type.Object({caseId:text,reason:text},{additionalProperties:false}),
 backtest:Type.Object({ruleId:text},{additionalProperties:false}),
 commit_rule:Type.Object({...lock,ruleId:text,stage:RuleStage,force:Type.Optional(Type.Boolean()),...capability},{additionalProperties:false}),
 compile:Type.Object({...ingest,...lock,allowPending:Type.Optional(Type.Boolean())},{additionalProperties:false}),
 verify:Type.Object({duckdbPath:text,receiptPath:Type.Optional(text)},{additionalProperties:false}),
 query:Type.Object({sql:text,limit},{additionalProperties:false}),
 query_verified_metric:Type.Object({
  metric:Type.Optional(text),
  filters:Type.Optional(Type.Record(Type.String(),scalar)),
  template:Type.Optional(text),
  parameters:Type.Optional(Type.Record(Type.String(),scalar)),
  limit,
 },{additionalProperties:false}),
 inspect_gate_schema:Type.Object({},{additionalProperties:false}),
 inspect_data_contract:Type.Object({},{additionalProperties:false}),
 get_case_evidence:Type.Object({caseId:text},{additionalProperties:false}),
 list_quarantine_summary:Type.Object({limit},{additionalProperties:false}),
 get_metering_summary:Type.Object({limit},{additionalProperties:false}),
 submit_finding:Type.Object({selector:Type.Object({sql:text},{additionalProperties:false}),rootCause:text},{additionalProperties:false}),
};
export type CommandName=keyof typeof CommandInputs;
export const CommandSchema=Type.Union(Object.entries(CommandInputs).map(([name,schema])=>Type.Object({type:Type.Literal(name),...schema.properties},{additionalProperties:false})));
// Preserve discriminants for handler narrowing (TypeBox map cannot infer literal keys).
export type Command = {[K in CommandName]: {type:K}&Static<(typeof CommandInputs)[K]>}[CommandName];
export const PRINCIPAL_ALLOWED_COMMANDS:Readonly<Record<Principal,readonly CommandName[]>>={
 'human-operator':Object.keys(CommandInputs) as CommandName[],
 'agent-scanner':['query','submit_finding'],
 'downstream-agent':['query','query_verified_metric','inspect_gate_schema','inspect_data_contract','list_quarantine_summary','get_metering_summary'],
};
const row=Type.Record(Type.String(),Type.Unknown());
const rows=Type.Array(row);
const gateMeta=Type.Object({source_sha256:Sha256Schema,clean_row_count:Type.Integer({minimum:0}),quarantined_conflict_rows:Type.Integer({minimum:0}),excluded_sensitive_columns:Type.Array(Type.String())},{additionalProperties:true});
const receipt=Type.Object({call_id:Type.String(),tool_name:Type.String(),rows_scanned:Type.Number(),rows_returned:Type.Number()},{additionalProperties:true});
const conservationSummary=Type.Object({raw:Type.Integer({minimum:0}),clean:Type.Integer({minimum:0}),quarantined:Type.Integer({minimum:0}),deduplicated:Type.Integer({minimum:0})},{additionalProperties:false});
const queryResultSchema=Type.Object({columns:Type.Array(Type.String()),rows,returned_rows:Type.Integer({minimum:0}),truncated:Type.Boolean(),data_gate_meta:gateMeta,metering_receipt:receipt},{additionalProperties:false});
export const CommandDataSchemas={
 scan:Type.Object({sourceHash:Sha256Schema,findings:rows,profile:row},{additionalProperties:true}),
 compile:Type.Object({meta:gateMeta,cleanViewDdl:Type.String(),dryRun:row},{additionalProperties:true}),
 query:queryResultSchema,
 query_verified_metric:queryResultSchema,
 decide:Type.Object({caseVersion:CaseVersionSchema,status:CaseStatus},{additionalProperties:false}),
 distill:Type.Object({ruleId:Type.String()},{additionalProperties:false}),
 backtest:Type.Object({passed:Type.Integer({minimum:0}),failed:Type.Integer({minimum:0}),contradictions:Type.Integer({minimum:0})},{additionalProperties:false}),
 commit_rule:Type.Object({ruleId:Type.String(),stage:RuleStage},{additionalProperties:false}),
 verify:Type.Object({valid:Type.Boolean()},{additionalProperties:false}),
 inspect_gate_schema:Type.Object({allowed_views:Type.Array(Type.String()),clean_view_columns:rows,clean_view_ddl:Type.String(),data_gate_meta:gateMeta,metering_receipt:receipt},{additionalProperties:false}),
 inspect_data_contract:Type.Object({
  contract_version:Type.String(),
  dataset_id:Type.Optional(Type.String()),
  source_file:Type.String(),
  source_sha256:Sha256Schema,
  chain_head_hash:Type.String(),
  data_health_index:Type.Number(),
  health_grade:Type.String(),
  conservation:conservationSummary,
  excluded_sensitive_columns:Type.Array(Type.String()),
  clean_view_columns:rows,
  quarantine_breakdown:rows,
  semantic_catalog:Type.Object({has_semantic_config:Type.Boolean(),metrics:rows,templates:rows},{additionalProperties:false}),
  access_policy:Type.Object({
   profile:Type.Enum(['local','commerce']),
   max_rows_per_query:Type.Integer({minimum:1}),
   max_offset:Type.Optional(Type.Integer({minimum:0})),
   billing_mode:Type.String(),
   free_tools:Type.Array(Type.String()),
   billable_tools:Type.Array(Type.String()),
   caller_quota:Type.Optional(row),
  },{additionalProperties:false}),
  data_gate_meta:gateMeta,
  metering_receipt:receipt,
 },{additionalProperties:false}),
 get_case_evidence:Type.Object({case:CaseSchema,caseVersion:CaseVersionSchema,evidence:rows},{additionalProperties:false}),
 list_quarantine_summary:Type.Object({total_quarantined_rows:Type.Integer({minimum:0}),by_finding:rows,sample_quarantined_records:rows,data_gate_meta:gateMeta,metering_receipt:receipt},{additionalProperties:false}),
 get_metering_summary:Type.Object({metering_summary:row,data_gate_meta:gateMeta},{additionalProperties:false}),
 submit_finding:Type.Object({findingId:Type.String(),affectedCount:Type.Integer({minimum:0})},{additionalProperties:false}),
} satisfies Record<CommandName, import('typebox').TSchema>;
export const CommandOutputs=Object.fromEntries(Object.entries(CommandDataSchemas).map(([name,schema])=>[name,EnvelopeSchema(schema)]));
