import { createHash, timingSafeEqual } from "node:crypto";
import { ContractError } from "../contracts/envelope.js";

export type BillingSeamMode = "local-key" | "custom-http-402" | "gateway-passthrough";

export interface CallerQuotaPolicy {
  maxConcurrent?: number;
  maxRequestsPerMinute?: number;
  maxDailyCalls?: number;
  maxDailyRows?: number;
}

export interface AccessAuthContext {
  datasetId: string;
  toolName: string;
  isBillableTool: boolean;
  bearerToken?: string;
  paymentProof?: string;
  requestId?: string;
}

export type AccessAuthResult =
  | {
      allowed: true;
      callerId: string;
      quotaOverride?: CallerQuotaPolicy;
      paymentRef?: string;
      metadata?: Record<string, unknown>;
    }
  | {
      allowed: false;
      httpStatus: 401 | 402 | 403 | 429;
      code: string;
      message: string;
      challenge?: Record<string, unknown>;
    };

/**
 * Extension seam for external payment / access authorization middleware.
 * Default local mode uses `LocalKeyQuotaAuthorizer`; external HTTP 402 / gateway
 * middlewares can plug in here without altering query execution or metering.
 */
export interface AccessAuthorizer {
  authorize(ctx: AccessAuthContext): AccessAuthResult | Promise<AccessAuthResult>;
}

export interface MeteringExportEvent {
  callId: string;
  occurredAt: string;
  datasetId?: string;
  callerId?: string;
  toolName: string;
  provenance: "verified" | "metric" | "free_sql";
  status: "ok" | "rejected";
  billable: boolean;
  chargeUnits: number;
  paymentRef?: string;
  rowsScanned: number;
  rowsReturned: number;
  estimatedTokens: number;
  estimatedRawTokensSaved: number;
  latencyMs: number;
}

/**
 * Extension seam for downstream billing / usage-push adapters.
 */
export interface MeteringExporter {
  onMetered(event: MeteringExportEvent): void | Promise<void>;
}

export interface LocalKeyEntry {
  token: string;
  callerId?: string;
  label?: string;
  allowedDatasets?: string[];
  quota?: CallerQuotaPolicy;
  enabled?: boolean;
}

/**
 * Derive a non-reversible caller identifier from an API key without storing plaintext keys.
 */
export function hashCallerKey(token: string): string {
  const digest = createHash("sha256").update(token, "utf8").digest("hex");
  return `key_${digest.slice(0, 12)}`;
}

function constantTimeStringMatch(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a, "utf8").digest();
  const hb = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(ha, hb);
}

/**
 * Local Bearer API key + per-dataset allowlist + per-key quota authorizer.
 */
export class LocalKeyQuotaAuthorizer implements AccessAuthorizer {
  private readonly entries: ReadonlyArray<LocalKeyEntry>;

  constructor(entries: readonly LocalKeyEntry[]) {
    this.entries = entries
      .filter((e) => e && e.enabled !== false && typeof e.token === "string" && e.token.length > 0)
      .map((e) => ({
        ...e,
        callerId: e.callerId?.trim() || hashCallerKey(e.token),
      }));
  }

  authorize(ctx: AccessAuthContext): AccessAuthResult {
    const supplied = ctx.bearerToken?.trim();
    if (!supplied) {
      return {
        allowed: false,
        httpStatus: 401,
        code: "CAPABILITY_REQUIRED",
        message: "Missing Authorization Bearer token.",
      };
    }

    let matched: LocalKeyEntry | undefined;
    for (const entry of this.entries) {
      if (constantTimeStringMatch(supplied, entry.token)) {
        matched = entry;
      }
    }
    if (!matched) {
      return {
        allowed: false,
        httpStatus: 401,
        code: "CAPABILITY_REQUIRED",
        message: "Invalid Authorization Bearer token.",
      };
    }

    if (
      Array.isArray(matched.allowedDatasets) &&
      matched.allowedDatasets.length > 0 &&
      !matched.allowedDatasets.includes("*") &&
      !matched.allowedDatasets.includes(ctx.datasetId)
    ) {
      return {
        allowed: false,
        httpStatus: 403,
        code: "CAPABILITY_REQUIRED",
        message: `Caller is not authorized for dataset '${ctx.datasetId}'.`,
      };
    }

    return {
      allowed: true,
      callerId: matched.callerId!,
      ...(matched.quota ? { quotaOverride: matched.quota } : {}),
    };
  }
}

export interface GatewaySeamSettingsInput {
  profile?: "commerce" | "local";
  maxRows?: number;
  maxOffset?: number;
  maxConcurrentPerCaller?: number;
  maxRequestsPerMinute?: number;
  maxDailyCalls?: number;
  maxDailyRows?: number;
  billingMode?: BillingSeamMode;
  billingVerifyEndpoint?: string;
  billingSecret?: string;
  clearBillingSecret?: boolean;
  meteringPushEndpoint?: string;
  meteringSecret?: string;
  clearMeteringSecret?: boolean;
}

export interface GatewaySeamState {
  profile: "commerce" | "local";
  maxRows: number;
  maxOffset: number;
  maxConcurrentPerCaller: number;
  maxRequestsPerMinute: number;
  maxDailyCalls: number;
  maxDailyRows: number;
  billingMode: BillingSeamMode;
  billingVerifyEndpoint: string;
  billingSecret?: string;
  meteringPushEndpoint: string;
  meteringSecret?: string;
}

export interface SanitizedGatewaySeamSettings {
  profile: "commerce" | "local";
  maxRows: number;
  maxOffset: number;
  maxConcurrentPerCaller: number;
  maxRequestsPerMinute: number;
  maxDailyCalls: number;
  maxDailyRows: number;
  billingMode: BillingSeamMode;
  billingVerifyEndpoint: string;
  hasBillingSecret: boolean;
  billingSecretMasked: string;
  meteringPushEndpoint: string;
  hasMeteringSecret: boolean;
  meteringSecretMasked: string;
  cliCommandPreview: string;
}

export const DEFAULT_GATEWAY_SEAM_SETTINGS: GatewaySeamState = {
  profile: "commerce",
  maxRows: 50,
  maxOffset: 100,
  maxConcurrentPerCaller: 2,
  maxRequestsPerMinute: 60,
  maxDailyCalls: 200,
  maxDailyRows: 500,
  billingMode: "local-key",
  billingVerifyEndpoint: "",
  meteringPushEndpoint: "",
};

function maskSecret(raw?: string): string {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return "";
  if (trimmed.length <= 6) return "****";
  return `${trimmed.slice(0, 3)}***${trimmed.slice(-4)}`;
}

function isLoopbackOrPrivateHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || host === "::1" || host === "0:0:0:0:0:0:0:1") return true;
  if (/^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host)) return true;
  const m172 = /^172\.(\d+)\./.exec(host);
  if (m172) {
    const second = Number(m172[1]);
    if (second >= 16 && second <= 31) return true;
  }
  return /^f[cd][0-9a-f]{2}:/.test(host) || /^fe[89ab][0-9a-f]:/.test(host);
}

function validateReservedEndpoint(raw: unknown, fieldName: string): string {
  if (raw === undefined || raw === null) return "";
  if (typeof raw !== "string" || raw.length > 512) {
    throw new ContractError("SCHEMA_INVALID", `Invalid ${fieldName}`);
  }
  const trimmed = raw.trim();
  if (!trimmed) return "";
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ContractError("SCHEMA_INVALID", `Invalid ${fieldName} URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ContractError(
      "SCHEMA_INVALID",
      `${fieldName} must use http: (loopback/private) or https:.`,
    );
  }
  if (parsed.protocol === "http:" && !isLoopbackOrPrivateHost(parsed.hostname)) {
    throw new ContractError(
      "OUTBOUND_BLOCKED",
      `Insecure remote endpoint for ${fieldName}: non-loopback endpoints must use https:.`,
    );
  }
  return trimmed;
}

function assertBoundedInt(
  raw: unknown,
  fallback: number,
  min: number,
  max: number,
  fieldName: string,
): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < min || raw > max) {
    throw new ContractError(
      "SCHEMA_INVALID",
      `${fieldName} must be an integer between ${min} and ${max}`,
    );
  }
  return raw;
}

export function validateGatewaySeamUpdate(
  current: GatewaySeamState,
  patch: GatewaySeamSettingsInput,
): GatewaySeamState {
  let profile = current.profile;
  if (patch.profile !== undefined) {
    if (patch.profile !== "commerce" && patch.profile !== "local") {
      throw new ContractError("SCHEMA_INVALID", "profile must be 'commerce' or 'local'");
    }
    profile = patch.profile;
  }

  let billingMode = current.billingMode;
  if (patch.billingMode !== undefined) {
    if (
      patch.billingMode !== "local-key" &&
      patch.billingMode !== "custom-http-402" &&
      patch.billingMode !== "gateway-passthrough"
    ) {
      throw new ContractError(
        "SCHEMA_INVALID",
        "billingMode must be one of: local-key, custom-http-402, gateway-passthrough",
      );
    }
    billingMode = patch.billingMode;
  }

  const maxRows = assertBoundedInt(patch.maxRows, current.maxRows, 1, 50, "maxRows");
  const maxOffset = assertBoundedInt(patch.maxOffset, current.maxOffset, 0, 10_000, "maxOffset");
  const maxConcurrentPerCaller = assertBoundedInt(
    patch.maxConcurrentPerCaller,
    current.maxConcurrentPerCaller,
    1,
    32,
    "maxConcurrentPerCaller",
  );
  const maxRequestsPerMinute = assertBoundedInt(
    patch.maxRequestsPerMinute,
    current.maxRequestsPerMinute,
    1,
    600,
    "maxRequestsPerMinute",
  );
  const maxDailyCalls = assertBoundedInt(
    patch.maxDailyCalls,
    current.maxDailyCalls,
    1,
    100_000,
    "maxDailyCalls",
  );
  const maxDailyRows = assertBoundedInt(
    patch.maxDailyRows,
    current.maxDailyRows,
    1,
    1_000_000,
    "maxDailyRows",
  );

  const billingVerifyEndpoint =
    patch.billingVerifyEndpoint !== undefined
      ? validateReservedEndpoint(patch.billingVerifyEndpoint, "billingVerifyEndpoint")
      : current.billingVerifyEndpoint;

  const meteringPushEndpoint =
    patch.meteringPushEndpoint !== undefined
      ? validateReservedEndpoint(patch.meteringPushEndpoint, "meteringPushEndpoint")
      : current.meteringPushEndpoint;

  let billingSecret = current.billingSecret;
  if (patch.clearBillingSecret === true) {
    billingSecret = undefined;
  } else if (patch.billingSecret !== undefined) {
    if (typeof patch.billingSecret !== "string" || patch.billingSecret.length > 512) {
      throw new ContractError("SCHEMA_INVALID", "Invalid billingSecret");
    }
    const trimmed = patch.billingSecret.trim();
    if (trimmed) billingSecret = trimmed;
  }

  let meteringSecret = current.meteringSecret;
  if (patch.clearMeteringSecret === true) {
    meteringSecret = undefined;
  } else if (patch.meteringSecret !== undefined) {
    if (typeof patch.meteringSecret !== "string" || patch.meteringSecret.length > 512) {
      throw new ContractError("SCHEMA_INVALID", "Invalid meteringSecret");
    }
    const trimmed = patch.meteringSecret.trim();
    if (trimmed) meteringSecret = trimmed;
  }

  return {
    profile,
    maxRows,
    maxOffset,
    maxConcurrentPerCaller,
    maxRequestsPerMinute,
    maxDailyCalls,
    maxDailyRows,
    billingMode,
    billingVerifyEndpoint,
    ...(billingSecret ? { billingSecret } : {}),
    meteringPushEndpoint,
    ...(meteringSecret ? { meteringSecret } : {}),
  };
}

export function sanitizeGatewaySeamSettings(
  state: GatewaySeamState,
): SanitizedGatewaySeamSettings {
  const cliParts = [
    "dataclinic mcp-http",
    "--registry <GATES_REGISTRY.json>",
    "--keys <CALLER_KEYS.json>",
    `--profile ${state.profile}`,
    `--max-rows ${state.maxRows}`,
    `--max-offset ${state.maxOffset}`,
    `--max-concurrent ${state.maxConcurrentPerCaller}`,
    `--max-rpm ${state.maxRequestsPerMinute}`,
    `--max-daily-calls ${state.maxDailyCalls}`,
    `--max-daily-rows ${state.maxDailyRows}`,
  ];
  return {
    profile: state.profile,
    maxRows: state.maxRows,
    maxOffset: state.maxOffset,
    maxConcurrentPerCaller: state.maxConcurrentPerCaller,
    maxRequestsPerMinute: state.maxRequestsPerMinute,
    maxDailyCalls: state.maxDailyCalls,
    maxDailyRows: state.maxDailyRows,
    billingMode: state.billingMode,
    billingVerifyEndpoint: state.billingVerifyEndpoint,
    hasBillingSecret: Boolean(state.billingSecret),
    billingSecretMasked: maskSecret(state.billingSecret),
    meteringPushEndpoint: state.meteringPushEndpoint,
    hasMeteringSecret: Boolean(state.meteringSecret),
    meteringSecretMasked: maskSecret(state.meteringSecret),
    cliCommandPreview: cliParts.join(" "),
  };
}

export function validateAndSanitizeGatewaySeamSettings(
  current: GatewaySeamState,
  patch: GatewaySeamSettingsInput,
): { nextState: GatewaySeamState; sanitized: SanitizedGatewaySeamSettings } {
  const nextState = validateGatewaySeamUpdate(current, patch);
  return {
    nextState,
    sanitized: sanitizeGatewaySeamSettings(nextState),
  };
}
