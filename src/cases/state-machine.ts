import { ALLOWED_TRANSITIONS, caseVersion, type Case, type CaseStatus } from '../contracts/case.js';
import { ContractError } from '../contracts/envelope.js';
export interface TransitionInput { sourceSha256: string; expectedCaseVersion: string; reason?: string }
/** Mutates only on a successful transition or source drift; callers persist drift even on error. */
export function transitionCase(current: Case, to: CaseStatus, input: TransitionInput): Case {
  if (ALLOWED_TRANSITIONS[current.status].length && input.sourceSha256 !== current.sourceSha256) {
    current.status = 'STALE'; current.updatedAt = new Date().toISOString();
    throw new ContractError('SOURCE_HASH_DRIFT', 'Source changed; rescan required');
  }
  if (input.expectedCaseVersion !== caseVersion(current)) throw new ContractError('STALE_CASE_VERSION', 'Case changed; reload before deciding');
  if (!ALLOWED_TRANSITIONS[current.status].includes(to)) throw new ContractError('ILLEGAL_TRANSITION', `${current.status} -> ${to}`);
  if (to === 'REJECTED' && !input.reason?.trim()) throw new ContractError('ILLEGAL_TRANSITION', 'Rejection requires a reason');
  if (input.reason?.trim()) current.evidence = [...(current.evidence ?? []), { transition: to, reason: input.reason.trim() }];
  current.status = to; current.updatedAt = new Date().toISOString();
  return current;
}
export function assertCompileReadiness(cases: readonly Case[], {allowPending = false}: {allowPending?: boolean} = {}): string[] {
  const pending = cases.filter(c => c.status === 'AWAITING_HUMAN' || c.status === 'RULE_DRAFTED').map(c => c.caseId);
  if (pending.length && !allowPending) throw new ContractError('ILLEGAL_TRANSITION', 'Pending cases block compilation', {caseIds: pending});
  const invalid = cases.filter(c => ['DETECTED','TRIALED','REJECTED','STALE'].includes(c.status));
  if (invalid.length) throw new ContractError('ILLEGAL_TRANSITION', 'Unresolved or stale cases cannot compile', {caseIds: invalid.map(c=>c.caseId)});
  return pending;
}
