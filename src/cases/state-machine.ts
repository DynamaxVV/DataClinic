import { Value } from 'typebox/value';
import { ALLOWED_TRANSITIONS, Sha256Schema, caseVersion, type Case, type CaseStatus } from '../contracts/case.js';
import { ContractError } from '../contracts/envelope.js';
/** actualSourceSha256 must be computed by the trusted server, never copied from a client request. */
export interface TransitionInput {
  actualSourceSha256: string;
  expectedSourceSha256: string;
  expectedCaseVersion: string;
  reason?: string;
  uiHintsPatch?: Record<string, unknown>;
}
export function transitionCase(current: Case, to: CaseStatus, input: TransitionInput): Case {
  if (!Value.Check(Sha256Schema,input.actualSourceSha256) || !Value.Check(Sha256Schema,input.expectedSourceSha256)) throw new ContractError('SCHEMA_INVALID','Invalid source hash');
  const allowed=ALLOWED_TRANSITIONS[current.status];
  if (!allowed) throw new ContractError('ILLEGAL_TRANSITION','Unknown case status');
  if (allowed.length && input.actualSourceSha256 !== current.sourceSha256) {
    current.status = 'STALE'; current.updatedAt = new Date().toISOString();
    throw new ContractError('SOURCE_HASH_DRIFT', 'Source changed; rescan required', {actualDrift:true});
  }
  if (input.expectedSourceSha256 !== current.sourceSha256) throw new ContractError('SOURCE_HASH_DRIFT','Client source binding is stale');
  if (input.expectedCaseVersion !== caseVersion(current)) throw new ContractError('STALE_CASE_VERSION', 'Case changed; reload before deciding');
  if (!allowed.includes(to)) throw new ContractError('ILLEGAL_TRANSITION', `${current.status} -> ${to}`);
  if (to === 'REJECTED' && !input.reason?.trim()) throw new ContractError('ILLEGAL_TRANSITION', 'Rejection requires a reason');
  if (to === 'COMPILED') current.evidence = [...(current.evidence ?? []), {transition: 'COMPILED', from: current.status}];
  if (input.reason?.trim()) current.evidence = [...(current.evidence ?? []), { transition: to, reason: input.reason.trim() }];
  if (input.uiHintsPatch) current.uiHints = { ...(current.uiHints ?? {}), ...input.uiHintsPatch };
  current.status = to; current.updatedAt = new Date().toISOString();
  return current;
}
export function assertCompileReadiness(cases: readonly Case[], {allowPending = false, actualSourceSha256}: {allowPending?: boolean;actualSourceSha256?:string} = {}) {
  const allowed:readonly string[]=['AUTO_APPROVED','APPROVED','QUARANTINED','ARCHIVED','AWAITING_HUMAN','RULE_DRAFTED'];
  const invalid=cases.filter(c=>!allowed.includes(c.status));
  if(invalid.length) throw new ContractError('ILLEGAL_TRANSITION','Cases are not ready for compilation',{caseIds:invalid.map(c=>c.caseId)});
  if(actualSourceSha256!==undefined && !Value.Check(Sha256Schema,actualSourceSha256)) throw new ContractError('SCHEMA_INVALID','Invalid current source hash');
  if(cases.some(c=>!Value.Check(Sha256Schema,c.sourceSha256))) throw new ContractError('SCHEMA_INVALID','Invalid case source hash');
  if(new Set(cases.map(c=>c.sourceSha256)).size>1 || (actualSourceSha256!==undefined && cases.some(c=>c.sourceSha256!==actualSourceSha256))) throw new ContractError('SOURCE_HASH_DRIFT','Compilation requires one current source snapshot');
  const quarantineCaseIds=cases.filter(c=>c.status==='AWAITING_HUMAN'||c.status==='RULE_DRAFTED').map(c=>c.caseId);
  if(quarantineCaseIds.length && !allowPending) throw new ContractError('ILLEGAL_TRANSITION','Pending cases block compilation',{caseIds:quarantineCaseIds});
  const compileReady:readonly string[]=['AUTO_APPROVED','APPROVED','QUARANTINED'];
  const readyCaseIds=cases.filter(c=>compileReady.includes(c.status)).map(c=>c.caseId);
  const archivedCaseIds=cases.filter(c=>c.status==='ARCHIVED').map(c=>c.caseId);
  return {readyCaseIds,quarantineCaseIds,archivedCaseIds};
}
