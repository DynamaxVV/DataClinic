import { Agent } from "@mariozechner/pi-agent-core";
import type { AgentTool } from "@mariozechner/pi-agent-core";
import type { AssistantMessage, Model } from "@mariozechner/pi-ai";
import type { RoleMetrics, TraceWriter } from "./types.js";

export function resolveBaseUrl(): string {
  return process.env.DATACLINIC_BASE_URL || "http://127.0.0.1:3425/v1";
}

export function resolveApiKey(): string {
  return process.env.DATACLINIC_API_KEY || "magpie";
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
  /^(?:antigravity|openrouter|openai|anthropic|google)\/|(?:^|\/)(?:gemini|gpt-|o1-|o3-|o4-|claude-)/i;

function isLoopbackOrPrivateHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || host === "127.0.0.1" || host === "::1") return true;
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  const m172 = /^172\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(host);
  if (m172) {
    const second = Number(m172[1]);
    return second >= 16 && second <= 31;
  }
  return false;
}

/**
 * Enforce local/domestic endpoint and model compliance before constructing an LLM client.
 */
export function assertCompliantLlmConfig(baseUrl: string, modelId: string): void {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new Error(`Invalid DATACLINIC_BASE_URL: ${baseUrl}`);
  }
  const hostname = parsed.hostname.toLowerCase();
  const isDomestic = ALLOWED_DOMESTIC_HOST_SUFFIXES.some(
    (suffix) => hostname === suffix || hostname.endsWith(`.${suffix}`),
  );
  if (!isLoopbackOrPrivateHost(hostname) && !isDomestic) {
    throw new Error(
      `Disallowed LLM endpoint '${hostname}': only localhost/private gateways or domestic compliant APIs are permitted.`,
    );
  }
  if (DISALLOWED_MODEL_RE.test(modelId.trim())) {
    throw new Error(
      `Disallowed overseas/proxy model '${modelId}': use local or domestic compliant models (e.g. opencode-go/deepseek-v4.1-flash).`,
    );
  }
}

export function createMagpieModel(modelId: string): Model<"openai-completions"> {
  const baseUrl = resolveBaseUrl();
  assertCompliantLlmConfig(baseUrl, modelId);
  return {
    id: modelId,
    name: modelId,
    api: "openai-completions",
    provider: "magpie",
    baseUrl,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 8192,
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
  trace?: TraceWriter;
}

export interface BoundedAgentResult {
  finalText: string;
  metrics: RoleMetrics;
  turnsUsed: number;
}

export async function runBoundedAgent(
  opts: RunBoundedAgentOptions,
): Promise<BoundedAgentResult> {
  const started = Date.now();
  const model = createMagpieModel(opts.modelId);
  let turns = 0;
  let llmCalls = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let costUsd = 0;
  let toolCalls = 0;
  let finalText = "";
  let errorMsg: string | undefined;

  let steeredFinal = false;
  let steeredGrace = false;
  const hardMaxTurns = opts.maxTurns + 2;
  const isSubmitTool = (name: string): boolean =>
    name === "submit_finding" || name === "submit_verdict";

  const agent = new Agent({
    initialState: {
      systemPrompt: opts.systemPrompt,
      model,
      thinkingLevel: "off",
      tools: opts.tools,
    },
    getApiKey: () => resolveApiKey(),
    toolExecution: "sequential",
    beforeToolCall: async ({ toolCall }) => {
      if (turns > hardMaxTurns) {
        return { block: true, reason: "Hard turn limit exhausted." };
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
        return { terminate: true };
      }
      return undefined;
    },
  });

  const unsub = agent.subscribe((event) => {
    if (event.type === "turn_start") {
      turns += 1;
      opts.trace?.write({
        timestamp: new Date().toISOString(),
        role: opts.roleName,
        type: "turn_start",
        detail: { turn: turns, model: opts.modelId },
      });
    } else if (event.type === "message_end" && event.message.role === "assistant") {
      const msg = event.message as AssistantMessage;
      llmCalls += 1;
      inputTokens += (msg.usage?.input ?? 0) + (msg.usage?.cacheRead ?? 0);
      outputTokens += msg.usage?.output ?? 0;
      costUsd += msg.usage?.cost?.total ?? 0;
      if (msg.stopReason === "error" || msg.stopReason === "aborted") {
        errorMsg = msg.errorMessage ?? `stopReason=${msg.stopReason}`;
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

  const isRetryableError = (text: string | undefined): boolean =>
    Boolean(
      text &&
        !isQuotaExhaustedError(text) &&
        /(?:403|429|500|502|503|504|overloaded|rate|timeout|Verify your account|fetch failed|ECONNRESET)/i.test(
          text,
        ),
    );

  const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      setTimeout(resolve, ms);
    });

  try {
    await agent.prompt(opts.userPrompt);
    await agent.waitForIdle();

    for (let attempt = 1; attempt <= 3; attempt += 1) {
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
      if (agent.state.messages.length === 0) {
        await agent.prompt(opts.userPrompt);
      } else {
        await agent.continue();
      }
      await agent.waitForIdle();
    }
  } finally {
    unsub();
  }

  const finalErr = errorMsg ?? agent.state.errorMessage;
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
