import { randomUUID } from "node:crypto";
import { Agent } from "@mariozechner/pi-agent-core";
import type { AgentTool } from "@mariozechner/pi-agent-core";
import { createAssistantMessageEventStream, streamSimple } from "@mariozechner/pi-ai";
import type { AssistantMessage, Model } from "@mariozechner/pi-ai";
import { ContractError } from "./contracts/envelope.js";
import type { RoleMetrics, TraceWriter } from "./types.js";

export const DATACLINIC_USER_AGENT = "DataClinic/0.4.1";

export function isOpenCodeEndpoint(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return host === "opencode.ai" || host.endsWith(".opencode.ai");
  } catch {
    return false;
  }
}

export function makeLlmSessionId(): string {
  return `ses_${randomUUID().replace(/-/g, "")}`;
}

/**
 * Build client HTTP headers for OpenAI-compatible gateways.
 * Identifies DataClinic honestly via `User-Agent` and attaches a stable
 * `x-opencode-session` header when communicating with OpenCode endpoints.
 */
export function buildLlmRequestHeaders(baseUrl: string, sessionId?: string): Record<string, string> {
  const headers: Record<string, string> = {
    "User-Agent": DATACLINIC_USER_AGENT,
  };
  if (isOpenCodeEndpoint(baseUrl)) {
    const trimmed = sessionId?.trim();
    headers["x-opencode-session"] = trimmed || makeLlmSessionId();
  }
  return headers;
}

export function resolveBaseUrl(): string {
  return process.env.DATACLINIC_BASE_URL?.trim() || "";
}

export function resolveApiKey(): string {
  return process.env.DATACLINIC_API_KEY?.trim() || "";
}

export function isQuotaExhaustedError(text: string | undefined): boolean {
  return Boolean(
    text &&
      /(?:resource has been exhausted|insufficient_quota|quota exceeded|credit balance|配额耗尽|额度耗尽|余额不足)/i.test(
        text,
      ),
  );
}

const ALLOWED_DOMESTIC_HOST_SUFFIXES = [
  "api.deepseek.com",
  "deepseek.com",
  "open.bigmodel.cn",
  "bigmodel.cn",
  "dashscope.aliyuncs.com",
  "aliyuncs.com",
  "volces.com",
  "api.siliconflow.cn",
  "siliconflow.cn",
  "api.moonshot.cn",
  "moonshot.cn",
  "baidubce.com",
  "tencentcloudapi.com",
  "hunyuan.cloud.tencent.com",
  "xf-yun.com",
  "minimaxi.com",
];

const DISALLOWED_MODEL_RE =
  /^(?:antigravity|openrouter|openai|anthropic|google)\/|(?:^|\/)(?:gemini|gpt-|chatgpt-|o1(?:$|[-_.])|o3(?:$|[-_.])|o4(?:$|[-_.])|claude-)/i;

function parseIpv4Octets(host: string): [number, number, number, number] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const parts = [m[1], m[2], m[3], m[4]];
  const nums: number[] = [];
  for (const p of parts) {
    if (p.length > 1 && p.startsWith("0")) return null;
    const n = Number(p);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0], nums[1], nums[2], nums[3]];
}

function isLoopbackOrPrivateIpv4(octets: [number, number, number, number]): boolean {
  const [a, b] = octets;
  if (a === 0) return false; // 0.0.0.0/8 is unspecified/wildcard, not loopback
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 10) return true; // 10.0.0.0/8 RFC1918
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
  return false;
}

export function isLoopbackOrPrivateHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || host === "::1" || host === "0:0:0:0:0:0:0:1") return true;
  if (host === "::" || host === "0.0.0.0") return false;
  const ipv4 = parseIpv4Octets(host);
  if (ipv4) return isLoopbackOrPrivateIpv4(ipv4);
  const mappedMatch = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(host);
  if (mappedMatch) {
    const mapped = parseIpv4Octets(mappedMatch[1]);
    return mapped ? isLoopbackOrPrivateIpv4(mapped) : false;
  }
  const mappedHexMatch = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (mappedHexMatch) {
    const hi = parseInt(mappedHexMatch[1], 16);
    const lo = parseInt(mappedHexMatch[2], 16);
    return isLoopbackOrPrivateIpv4([(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff]);
  }
  // IPv6 ULA (fc00::/7) and link-local (fe80::/10)
  if (/^f[cd][0-9a-f]{2}:/.test(host) || /^fe[89ab][0-9a-f]:/.test(host)) return true;
  return false;
}

export interface LlmComplianceOptions {
  /** Opt-in to allow non-domestic public HTTPS OpenAI-compatible gateways and custom model IDs in redacted mode. */
  allowCustomEndpoint?: boolean;
}

/**
 * Validate model identifier against overseas/proxy model restrictions (safe in offline mode too).
 */
export function assertCompliantModelName(
  modelId: string,
  opts?: LlmComplianceOptions,
): void {
  const trimmedModel = modelId.trim();
  if (!trimmedModel || trimmedModel.length > 128) {
    throw new ContractError(
      "OUTBOUND_BLOCKED",
      `Disallowed empty or oversized model '${modelId}': specify a valid model identifier.`,
    );
  }
  if (!opts?.allowCustomEndpoint && DISALLOWED_MODEL_RE.test(trimmedModel)) {
    throw new ContractError(
      "OUTBOUND_BLOCKED",
      `Disallowed overseas/proxy model '${modelId}': use local or domestic compliant models (e.g. deepseek-flash or qwen2.5:14b).`,
    );
  }
}

/**
 * Enforce local/domestic endpoint and model compliance before constructing an LLM client.
 */
export function assertCompliantLlmConfig(
  baseUrl: string,
  modelId: string,
  privacyMode?: "offline" | "redacted" | "local-llm",
  opts?: LlmComplianceOptions,
): void {
  if (privacyMode === "offline") {
    throw new ContractError(
      "OUTBOUND_BLOCKED",
      "LLM endpoint usage is forbidden in 'offline' mode.",
    );
  }
  if (!baseUrl || !baseUrl.trim()) {
    throw new ContractError(
      "OUTBOUND_BLOCKED",
      "LLM endpoint is not configured: set DATACLINIC_BASE_URL (or configure it in Studio Settings), e.g. http://127.0.0.1:11434/v1 or https://api.deepseek.com/v1.",
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new ContractError("OUTBOUND_BLOCKED", `Invalid DATACLINIC_BASE_URL: ${baseUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ContractError(
      "OUTBOUND_BLOCKED",
      `Disallowed LLM protocol '${parsed.protocol}': only http: (loopback/private) or https: (remote gateways) are permitted.`,
    );
  }
  const hostname = parsed.hostname.toLowerCase();
  const bareHost = hostname.replace(/^\[|\]$/g, "");
  if (bareHost === "0.0.0.0" || bareHost === "::" || bareHost === "0:0:0:0:0:0:0:0") {
    throw new ContractError(
      "OUTBOUND_BLOCKED",
      `Disallowed LLM endpoint '${hostname}': unspecified wildcard host is not permitted.`,
    );
  }
  const isLocal = isLoopbackOrPrivateHost(hostname);
  const isDomestic = ALLOWED_DOMESTIC_HOST_SUFFIXES.some(
    (suffix) => hostname === suffix || hostname.endsWith(`.${suffix}`),
  );
  if (privacyMode === "local-llm" && !isLocal) {
    throw new ContractError(
      "OUTBOUND_BLOCKED",
      `Disallowed LLM endpoint '${hostname}' for local-llm mode: only localhost or private intranet hosts are permitted.`,
    );
  }
  if (!isLocal && !isDomestic && !opts?.allowCustomEndpoint) {
    throw new ContractError(
      "OUTBOUND_BLOCKED",
      `Disallowed LLM endpoint '${hostname}': only localhost/private gateways or domestic compliant APIs are permitted.`,
    );
  }
  if (!isLocal && parsed.protocol !== "https:") {
    throw new ContractError(
      "OUTBOUND_BLOCKED",
      `Insecure LLM endpoint '${baseUrl}': remote APIs must use https:.`,
    );
  }
  assertCompliantModelName(modelId, opts);
}

export function createOpenAiCompatModel(
  modelId: string,
  opts?: {
    baseUrl?: string;
    privacyMode?: "offline" | "redacted" | "local-llm";
    allowCustomEndpoint?: boolean;
    sessionId?: string;
  },
): Model<"openai-completions"> {
  const baseUrl = opts?.baseUrl?.trim() || resolveBaseUrl();
  assertCompliantLlmConfig(baseUrl, modelId, opts?.privacyMode, {
    allowCustomEndpoint: opts?.allowCustomEndpoint,
  });
  const headers = buildLlmRequestHeaders(baseUrl, opts?.sessionId);
  return {
    id: modelId,
    name: modelId,
    api: "openai-completions",
    provider: "openai-compat",
    baseUrl,
    headers,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 32_768,
    compat: {
      supportsStore: false,
      supportsDeveloperRole: false,
      supportsStrictMode: false,
      supportsReasoningEffort: false,
      supportsUsageInStreaming: true,
      maxTokensField: "max_tokens",
    },
  };
}

export interface RunBoundedAgentOptions {
  roleName: string;
  systemPrompt: string;
  userPrompt: string;
  modelId: string;
  tools: AgentTool<any>[];
  maxTurns: number;
  wallClockTimeoutMs?: number;
  perCallTimeoutMs?: number;
  maxToolCallsPerTurn?: number;
  streamFn?: NonNullable<ConstructorParameters<typeof Agent>[0]>["streamFn"];
  trace?: TraceWriter;
  endpoint?: string;
  apiKey?: string;
  privacyMode?: "offline" | "redacted" | "local-llm";
  allowCustomEndpoint?: boolean;
  sessionId?: string;
  signal?: AbortSignal;
}

export interface BoundedAgentResult {
  finalText: string;
  metrics: RoleMetrics;
  turnsUsed: number;
}

export async function runBoundedAgent(
  opts: RunBoundedAgentOptions,
): Promise<BoundedAgentResult> {
  opts.signal?.throwIfAborted();
  const started = Date.now();
  const agentSessionId = opts.sessionId?.trim() || makeLlmSessionId();
  const model = createOpenAiCompatModel(opts.modelId, {
    baseUrl: opts.endpoint,
    privacyMode: opts.privacyMode,
    allowCustomEndpoint: opts.allowCustomEndpoint,
    sessionId: agentSessionId,
  });
  let turns = 0;
  let llmCalls = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let costUsd = 0;
  let toolCalls = 0;
  let toolCallsInTurn = 0;
  let finalText = "";
  let errorMsg: string | undefined;

  let steeredFinal = false;
  let steeredGrace = false;
  let terminatedByTurnLimit = false;
  let terminatedByWallClock = false;
  const hardMaxTurns = Math.max(1, opts.maxTurns) + 2;
  const maxToolCallsPerTurn = Math.max(1, opts.maxToolCallsPerTurn ?? 8);
  const wallClockTimeoutMs = Math.max(50, opts.wallClockTimeoutMs ?? 120_000);
  const wallDeadlineAt = started + wallClockTimeoutMs;
  const wallController = new AbortController();
  const isSubmitTool = (name: string): boolean =>
    name === "submit_finding" || name === "submit_verdict";

  const baseStreamFn = opts.streamFn ?? streamSimple;
  const boundedStreamFn: NonNullable<ConstructorParameters<typeof Agent>[0]>["streamFn"] = (
    m,
    ctx,
    streamOpts,
  ) => {
    if (
      terminatedByTurnLimit ||
      terminatedByWallClock ||
      turns > hardMaxTurns ||
      wallController.signal.aborted ||
      streamOpts?.signal?.aborted
    ) {
      const stream = createAssistantMessageEventStream();
      const abortedMsg: AssistantMessage = {
        role: "assistant",
        content: [],
        api: m.api,
        provider: m.provider,
        model: m.id,
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "aborted",
        errorMessage: terminatedByWallClock ? "Wall-clock timeout exceeded" : "Hard turn limit reached",
        timestamp: Date.now(),
      };
      queueMicrotask(() => {
        stream.push({ type: "error", reason: "aborted", error: abortedMsg });
        stream.end();
      });
      return stream;
    }
    const remainingWallMs = Math.max(50, wallDeadlineAt - Date.now());
    const defaultPerCallMs = Math.min(wallClockTimeoutMs, opts.perCallTimeoutMs ?? 60_000);
    const perCallMs = Math.max(50, Math.min(remainingWallMs, defaultPerCallMs));
    const signals = [wallController.signal, streamOpts?.signal, opts.signal].filter(
      (signal): signal is AbortSignal => Boolean(signal),
    );
    const mergedSignal = AbortSignal.any(signals);
    const baseOptsObj = (streamOpts ?? {}) as Record<string, unknown>;
    return baseStreamFn(m, ctx, {
      ...baseOptsObj,
      signal: mergedSignal,
      timeoutMs: (typeof baseOptsObj.timeoutMs === "number" ? baseOptsObj.timeoutMs : undefined) ?? perCallMs,
      maxRetries: (typeof baseOptsObj.maxRetries === "number" ? baseOptsObj.maxRetries : undefined) ?? 1,
    } as typeof streamOpts);
  };

  const agent = new Agent({
    sessionId: agentSessionId,
    initialState: {
      systemPrompt: opts.systemPrompt,
      model,
      thinkingLevel: "off",
      tools: opts.tools,
    },
    streamFn: boundedStreamFn,
    getApiKey: () => opts.apiKey?.trim() || resolveApiKey(),
    toolExecution: "sequential",
    beforeToolCall: async ({ toolCall }) => {
      if (terminatedByWallClock) {
        return { block: true, reason: "Wall-clock timeout exceeded." };
      }
      if (turns > hardMaxTurns) {
        terminatedByTurnLimit = true;
        agent.abort();
        return { block: true, reason: "Hard turn limit exhausted." };
      }
      toolCallsInTurn += 1;
      if (toolCallsInTurn > maxToolCallsPerTurn) {
        return {
          block: true,
          reason: `Per-turn tool call limit (${maxToolCallsPerTurn}) exceeded.`,
        };
      }
      if (turns > opts.maxTurns && !isSubmitTool(toolCall.name)) {
        return {
          block: true,
          reason: `Exploration turn budget (${opts.maxTurns}) exhausted. Exploratory tools are now disabled; call submit_finding / submit_verdict directly to submit verified findings, or finish.`,
        };
      }
      return undefined;
    },
    afterToolCall: async ({ toolCall }) => {
      if (turns === opts.maxTurns - 1 && !steeredFinal && opts.maxTurns >= 3) {
        steeredFinal = true;
        agent.steer({
          role: "user",
          content:
            "BUDGET WARNING: You have 1 exploration turn remaining. Finish verifying and immediately submit any confirmed findings via your submit tool.",
          timestamp: Date.now(),
        });
      } else if (
        turns === opts.maxTurns &&
        !isSubmitTool(toolCall.name) &&
        !steeredGrace
      ) {
        steeredGrace = true;
        agent.steer({
          role: "user",
          content:
            "EXPLORATION BUDGET EXHAUSTED: Query tools are now disabled. You have up to 2 submission grace turns left ONLY to call submit_finding / submit_verdict for verified findings (or stop cleanly if none).",
          timestamp: Date.now(),
        });
      }
      if (turns >= hardMaxTurns) {
        terminatedByTurnLimit = true;
        agent.abort();
        return { terminate: true };
      }
      return undefined;
    },
  });

  const unsub = agent.subscribe((event) => {
    if (event.type === "turn_start") {
      turns += 1;
      toolCallsInTurn = 0;
      opts.trace?.write({
        timestamp: new Date().toISOString(),
        role: opts.roleName,
        type: "turn_start",
        detail: { turn: turns, model: opts.modelId },
      });
      if (turns > hardMaxTurns) {
        terminatedByTurnLimit = true;
        agent.abort();
      }
    } else if (event.type === "turn_end") {
      if (turns >= hardMaxTurns) {
        terminatedByTurnLimit = true;
        agent.abort();
      }
    } else if (event.type === "message_end" && event.message.role === "assistant") {
      const msg = event.message as AssistantMessage;
      llmCalls += 1;
      inputTokens += (msg.usage?.input ?? 0) + (msg.usage?.cacheRead ?? 0);
      outputTokens += msg.usage?.output ?? 0;
      costUsd += msg.usage?.cost?.total ?? 0;
      if (msg.stopReason === "error" || msg.stopReason === "aborted") {
        if (!(msg.stopReason === "aborted" && terminatedByTurnLimit && !terminatedByWallClock)) {
          errorMsg = msg.errorMessage ?? `stopReason=${msg.stopReason}`;
        }
      }
      const textParts = msg.content
        .filter((b): b is { type: "text"; text: string } => b.type === "text")
        .map((b) => b.text);
      if (textParts.length > 0) {
        finalText = textParts.join("\n");
      }
      opts.trace?.write({
        timestamp: new Date().toISOString(),
        role: opts.roleName,
        type: "assistant_message",
        detail: {
          stopReason: msg.stopReason,
          errorMessage: msg.errorMessage,
          usage: msg.usage,
          toolCallCount: msg.content.filter((b) => b.type === "toolCall").length,
        },
      });
    } else if (event.type === "tool_execution_end") {
      toolCalls += 1;
      let errText: string | undefined;
      if (event.isError) {
        const blocks = (event.result as { content?: { type?: string; text?: string }[] } | undefined)?.content;
        const first = Array.isArray(blocks)
          ? blocks.find((b) => b?.type === "text" && typeof b.text === "string")?.text
          : undefined;
        if (first) errText = first.slice(0, 300);
      }
      opts.trace?.write({
        timestamp: new Date().toISOString(),
        role: opts.roleName,
        type: "tool_execution_end",
        detail: {
          toolName: event.toolName,
          isError: event.isError,
          ...(errText ? { error: errText } : {}),
        },
      });
    }
  });
  const abortAgent = () => agent.abort();
  opts.signal?.addEventListener("abort", abortAgent, { once: true });
  if (opts.signal?.aborted) abortAgent();

  const isRetryableError = (text: string | undefined): boolean =>
    Boolean(
      text &&
        !isQuotaExhaustedError(text) &&
        /(?:403|429|500|502|503|504|overloaded|rate|timeout|Verify your account|fetch failed|ECONNRESET)/i.test(
          text,
        ),
    );

  const makeWallTimeoutError = (): Error =>
    new Error(
      `[${opts.roleName}] LLM wall-clock timeout exceeded (${wallClockTimeoutMs}ms, model=${opts.modelId}, turns=${turns}, llmCalls=${llmCalls}, toolCalls=${toolCalls})`,
    );

  let rejectWallDeadline: ((err: Error) => void) | undefined;
  const wallDeadlinePromise = new Promise<never>((_resolve, reject) => {
    rejectWallDeadline = reject;
  });
  // Guard against unhandled rejection if the agent settles before wallTimer fires or fails earlier.
  wallDeadlinePromise.catch(() => {});

  const sleep = (ms: number): Promise<void> =>
    new Promise((resolve, reject) => {
      if (opts.signal?.aborted) {
        reject(opts.signal.reason);
        return;
      }
      if (wallController.signal.aborted || terminatedByWallClock) {
        reject(makeWallTimeoutError());
        return;
      }
      const onAbort = () => {
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onExternalAbort);
        reject(makeWallTimeoutError());
      };
      const onExternalAbort = () => {
        clearTimeout(timer);
        wallController.signal.removeEventListener("abort", onAbort);
        reject(opts.signal?.reason);
      };
      const timer = setTimeout(() => {
        wallController.signal.removeEventListener("abort", onAbort);
        opts.signal?.removeEventListener("abort", onExternalAbort);
        resolve();
      }, ms);
      timer.unref?.();
      wallController.signal.addEventListener("abort", onAbort, { once: true });
      opts.signal?.addEventListener("abort", onExternalAbort, { once: true });
    });

  const raceWall = <T>(promise: Promise<T>): Promise<T> => {
    if (terminatedByWallClock || wallController.signal.aborted) {
      promise.catch(() => {});
      return Promise.reject(makeWallTimeoutError());
    }
    promise.catch(() => {});
    return Promise.race([promise, wallDeadlinePromise]);
  };

  const wallTimer = setTimeout(() => {
    terminatedByWallClock = true;
    wallController.abort();
    try {
      agent.abort();
    } catch {
      // Best-effort abort; Promise.race immediately unblocks awaiting callers
    }
    rejectWallDeadline?.(makeWallTimeoutError());
  }, wallClockTimeoutMs);
  wallTimer.unref?.();

  try {
    await raceWall(agent.prompt(opts.userPrompt));
    await raceWall(agent.waitForIdle());

    for (let attempt = 1; attempt <= 3; attempt += 1) {
      if (terminatedByTurnLimit || terminatedByWallClock) break;
      const lastErr = errorMsg ?? agent.state.errorMessage;
      if (!lastErr || isQuotaExhaustedError(lastErr) || !isRetryableError(lastErr)) break;

      const msgs = agent.state.messages;
      const tail = msgs[msgs.length - 1] as { role?: string; stopReason?: string } | undefined;
      if (tail?.role !== "assistant" || tail?.stopReason !== "error") break;

      turns = Math.max(0, turns - 1);
      errorMsg = undefined;
      agent.state.messages = msgs.slice(0, -1);

      opts.trace?.write({
        timestamp: new Date().toISOString(),
        role: opts.roleName,
        type: "llm_retry",
        detail: { attempt, model: opts.modelId, error: lastErr.slice(0, 300) },
      });

      await sleep(3000 * 2 ** (attempt - 1));
      if (terminatedByWallClock) break;
      if (agent.state.messages.length === 0) {
        await raceWall(agent.prompt(opts.userPrompt));
      } else {
        await raceWall(agent.continue());
      }
      await raceWall(agent.waitForIdle());
    }
  } finally {
    clearTimeout(wallTimer);
    opts.signal?.removeEventListener("abort", abortAgent);
    unsub();
  }

  opts.signal?.throwIfAborted();

  if (terminatedByWallClock) {
    throw makeWallTimeoutError();
  }

  const finalErr = terminatedByTurnLimit ? errorMsg : (errorMsg ?? agent.state.errorMessage);
  if (finalErr) {
    if (isQuotaExhaustedError(finalErr)) {
      throw new Error(
        `[${opts.roleName}] 模型额度耗尽或受限 (${opts.modelId})，已暂停且未切换模型: ${finalErr}`,
      );
    }
    throw new Error(`[${opts.roleName}] LLM failure (${opts.modelId}): ${finalErr}`);
  }

  return {
    finalText,
    turnsUsed: turns,
    metrics: {
      model: opts.modelId,
      llmCalls,
      inputTokens,
      outputTokens,
      costUsd,
      toolCalls,
      wallTimeMs: Date.now() - started,
    },
  };
}
