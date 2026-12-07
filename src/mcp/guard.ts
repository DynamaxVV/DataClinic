import { ContractError } from "../contracts/envelope.js";
import type { CallerQuotaPolicy } from "./billing.js";
import type { GateMeteringLedger } from "./metering.js";

export interface GateAccessGuardOptions {
  maxConcurrentPerCaller?: number;
  maxRequestsPerMinute?: number;
  maxDailyCalls?: number;
  maxDailyRows?: number;
  now?: () => number;
}

export interface CallerQuotaSnapshot {
  caller_id: string;
  max_concurrent: number;
  max_requests_per_minute: number;
  daily_calls_used: number;
  daily_calls_limit: number;
  remaining_daily_calls: number;
  daily_rows_used: number;
  daily_rows_limit: number;
  remaining_daily_rows: number;
}

/**
 * Per-caller concurrency, sliding-window RPM, and persistent daily billable
 * call/row budget circuit breaker to stop scrape loops and enumeration abuse.
 */
export class GateAccessGuard {
  readonly maxConcurrentPerCaller: number;
  readonly maxRequestsPerMinute: number;
  readonly maxDailyCalls: number;
  readonly maxDailyRows: number;
  private readonly now: () => number;
  private readonly inFlight = new Map<string, number>();
  private readonly rpmTimestamps = new Map<string, number[]>();
  private readonly reservedCalls = new Map<string, number>();
  private readonly reservedRows = new Map<string, number>();

  constructor(options: GateAccessGuardOptions = {}) {
    this.maxConcurrentPerCaller = Math.max(1, Math.floor(options.maxConcurrentPerCaller ?? 2));
    this.maxRequestsPerMinute = Math.max(1, Math.floor(options.maxRequestsPerMinute ?? 60));
    this.maxDailyCalls = Math.max(1, Math.floor(options.maxDailyCalls ?? 200));
    this.maxDailyRows = Math.max(1, Math.floor(options.maxDailyRows ?? 500));
    this.now = options.now ?? (() => Date.now());
  }

  private resolvePolicy(override?: CallerQuotaPolicy) {
    return {
      maxConcurrent: Math.max(
        1,
        Math.floor(override?.maxConcurrent ?? this.maxConcurrentPerCaller),
      ),
      maxRpm: Math.max(
        1,
        Math.floor(override?.maxRequestsPerMinute ?? this.maxRequestsPerMinute),
      ),
      maxDailyCalls: Math.max(
        1,
        Math.floor(override?.maxDailyCalls ?? this.maxDailyCalls),
      ),
      maxDailyRows: Math.max(
        1,
        Math.floor(override?.maxDailyRows ?? this.maxDailyRows),
      ),
    };
  }

  /**
   * Acquire an in-flight concurrency slot and check sliding-window RPM.
   * Note: RPM is incremented even when queries later fail AST/SQL validation,
   * preventing zero-cost error-flood abuse.
   */
  acquireSlot(params: {
    callerId: string;
    quotaOverride?: CallerQuotaPolicy;
  }): () => void {
    const policy = this.resolvePolicy(params.quotaOverride);
    const active = this.inFlight.get(params.callerId) ?? 0;
    if (active >= policy.maxConcurrent) {
      throw new ContractError(
        "QUERY_REJECTED",
        `Concurrency limit exceeded for caller '${params.callerId}' (limit=${policy.maxConcurrent})`,
        {
          stage: "quota",
          httpStatus: 429,
          reason: "concurrent_limit",
          callerId: params.callerId,
          limit: policy.maxConcurrent,
          current: active,
        },
      );
    }

    const nowMs = this.now();
    const cutoff = nowMs - 60_000;
    const recent = (this.rpmTimestamps.get(params.callerId) ?? []).filter((ts) => ts > cutoff);
    if (recent.length >= policy.maxRpm) {
      this.rpmTimestamps.set(params.callerId, recent);
      throw new ContractError(
        "QUERY_REJECTED",
        `Rate limit exceeded for caller '${params.callerId}' (${policy.maxRpm} req/min)`,
        {
          stage: "quota",
          httpStatus: 429,
          reason: "rate_limit",
          callerId: params.callerId,
          limit: policy.maxRpm,
          current: recent.length,
        },
      );
    }
    recent.push(nowMs);
    this.rpmTimestamps.set(params.callerId, recent);
    this.inFlight.set(params.callerId, active + 1);

    let released = false;
    return () => {
      if (released) return;
      released = true;
      const cur = this.inFlight.get(params.callerId) ?? 0;
      if (cur <= 1) this.inFlight.delete(params.callerId);
      else this.inFlight.set(params.callerId, cur - 1);
    };
  }

  /**
   * Reserve persistent + in-flight daily billable call/row budgets before query execution
   * and clamp the query row cap to the remaining daily row budget to eliminate overshoot
   * and cross-dataset TOCTOU races.
   */
  reserveDailyBudget(params: {
    callerId: string;
    ledger: GateMeteringLedger;
    isBillable: boolean;
    requestedMaxRows: number;
    quotaOverride?: CallerQuotaPolicy;
  }): { effectiveMaxRows: number; settle: () => void } {
    const reqMax = Math.max(1, Math.floor(params.requestedMaxRows));
    if (!params.isBillable) {
      return { effectiveMaxRows: reqMax, settle: () => {} };
    }
    const policy = this.resolvePolicy(params.quotaOverride);
    const dayPrefix = new Date(this.now()).toISOString().slice(0, 10);
    const usage = params.ledger.getCallerDailyUsage(params.callerId, dayPrefix);
    const pendingCalls = this.reservedCalls.get(params.callerId) ?? 0;
    const pendingRows = this.reservedRows.get(params.callerId) ?? 0;
    const totalCalls = usage.billableCalls + pendingCalls;
    const totalRows = usage.rowsReturned + pendingRows;

    if (totalCalls >= policy.maxDailyCalls) {
      throw new ContractError(
        "QUERY_REJECTED",
        `Daily billable query limit exceeded for caller '${params.callerId}' (${totalCalls}/${policy.maxDailyCalls})`,
        {
          stage: "quota",
          httpStatus: 429,
          reason: "daily_call_quota",
          callerId: params.callerId,
          limit: policy.maxDailyCalls,
          current: totalCalls,
        },
      );
    }
    const remainingRows = policy.maxDailyRows - totalRows;
    if (remainingRows <= 0) {
      throw new ContractError(
        "QUERY_REJECTED",
        `Daily returned-row budget exceeded for caller '${params.callerId}' (${totalRows}/${policy.maxDailyRows})`,
        {
          stage: "quota",
          httpStatus: 429,
          reason: "daily_row_quota",
          callerId: params.callerId,
          limit: policy.maxDailyRows,
          current: totalRows,
        },
      );
    }
    const effectiveMaxRows = Math.min(reqMax, remainingRows);
    this.reservedCalls.set(params.callerId, pendingCalls + 1);
    this.reservedRows.set(params.callerId, pendingRows + effectiveMaxRows);

    let settled = false;
    return {
      effectiveMaxRows,
      settle: () => {
        if (settled) return;
        settled = true;
        const curCalls = this.reservedCalls.get(params.callerId) ?? 0;
        if (curCalls <= 1) this.reservedCalls.delete(params.callerId);
        else this.reservedCalls.set(params.callerId, curCalls - 1);
        const curRows = this.reservedRows.get(params.callerId) ?? 0;
        if (curRows <= effectiveMaxRows) this.reservedRows.delete(params.callerId);
        else this.reservedRows.set(params.callerId, curRows - effectiveMaxRows);
      },
    };
  }

  /**
   * Assert persistent + in-flight daily billable call & cumulative returned-row budgets.
   * Free tools (e.g. `inspect_data_contract`) skip this check.
   */
  assertDailyBudget(params: {
    callerId: string;
    ledger: GateMeteringLedger;
    isBillable: boolean;
    quotaOverride?: CallerQuotaPolicy;
  }): void {
    if (!params.isBillable) return;
    const policy = this.resolvePolicy(params.quotaOverride);
    const dayPrefix = new Date(this.now()).toISOString().slice(0, 10);
    const usage = params.ledger.getCallerDailyUsage(params.callerId, dayPrefix);
    const totalCalls = usage.billableCalls + (this.reservedCalls.get(params.callerId) ?? 0);
    const totalRows = usage.rowsReturned + (this.reservedRows.get(params.callerId) ?? 0);

    if (totalCalls >= policy.maxDailyCalls) {
      throw new ContractError(
        "QUERY_REJECTED",
        `Daily billable query limit exceeded for caller '${params.callerId}' (${totalCalls}/${policy.maxDailyCalls})`,
        {
          stage: "quota",
          httpStatus: 429,
          reason: "daily_call_quota",
          callerId: params.callerId,
          limit: policy.maxDailyCalls,
          current: totalCalls,
        },
      );
    }
    if (totalRows >= policy.maxDailyRows) {
      throw new ContractError(
        "QUERY_REJECTED",
        `Daily returned-row budget exceeded for caller '${params.callerId}' (${totalRows}/${policy.maxDailyRows})`,
        {
          stage: "quota",
          httpStatus: 429,
          reason: "daily_row_quota",
          callerId: params.callerId,
          limit: policy.maxDailyRows,
          current: totalRows,
        },
      );
    }
  }

  /**
   * Convenience combined guard (concurrency + RPM + persistent daily budget).
   */
  acquire(params: {
    callerId: string;
    ledger: GateMeteringLedger;
    isBillable: boolean;
    quotaOverride?: CallerQuotaPolicy;
  }): () => void {
    const release = this.acquireSlot({
      callerId: params.callerId,
      quotaOverride: params.quotaOverride,
    });
    try {
      this.assertDailyBudget(params);
      return release;
    } catch (err) {
      release();
      throw err;
    }
  }

  getQuotaSnapshot(
    callerId: string,
    ledger: GateMeteringLedger,
    quotaOverride?: CallerQuotaPolicy,
  ): CallerQuotaSnapshot {
    const policy = this.resolvePolicy(quotaOverride);
    const dayPrefix = new Date(this.now()).toISOString().slice(0, 10);
    const usage = ledger.getCallerDailyUsage(callerId, dayPrefix);
    const usedCalls = usage.billableCalls + (this.reservedCalls.get(callerId) ?? 0);
    const usedRows = usage.rowsReturned + (this.reservedRows.get(callerId) ?? 0);
    return {
      caller_id: callerId,
      max_concurrent: policy.maxConcurrent,
      max_requests_per_minute: policy.maxRpm,
      daily_calls_used: usedCalls,
      daily_calls_limit: policy.maxDailyCalls,
      remaining_daily_calls: Math.max(0, policy.maxDailyCalls - usedCalls),
      daily_rows_used: usedRows,
      daily_rows_limit: policy.maxDailyRows,
      remaining_daily_rows: Math.max(0, policy.maxDailyRows - usedRows),
    };
  }
}
