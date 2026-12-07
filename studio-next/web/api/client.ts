declare global {
  interface Window {
    __STUDIO_TOKEN__?: string;
  }
}

export interface ApiCallResult<T> {
  data: T;
  latencyMs: number;
  cacheStatus: string;
}

let activeSessionId: string | null = null;
let onLatencyHook: ((ms: number, cacheStatus: string) => void) | null = null;

export function setActiveSessionId(id: string | null): void {
  activeSessionId = id;
}

export function setLatencyObserver(fn: (ms: number, cacheStatus: string) => void): void {
  onLatencyHook = fn;
}

export function getStudioToken(): string {
  return window.__STUDIO_TOKEN__ ?? "";
}

export async function apiRequest<T>(
  path: string,
  options: {
    method?: string;
    body?: unknown;
    rawBody?: BodyInit;
    headers?: Record<string, string>;
  } = {},
): Promise<ApiCallResult<T>> {
  const start = performance.now();
  const headers: Record<string, string> = {
    "X-Studio-Token": getStudioToken(),
    ...(options.headers ?? {}),
  };
  if (activeSessionId) {
    headers["X-Studio-Session-Id"] = activeSessionId;
  }

  let body: BodyInit | undefined = options.rawBody;
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(options.body);
  }

  const res = await fetch(path, {
    method: options.method ?? "GET",
    headers,
    body,
  });

  const elapsed = Number((performance.now() - start).toFixed(1));
  const cacheStatus = res.headers.get("X-Studio-Cache") ?? (res.status === 304 ? "HIT-304" : "DIRECT");
  onLatencyHook?.(elapsed, cacheStatus);

  const json = (await res.json()) as {
    ok?: boolean;
    data?: T;
    error?: { code?: string; message?: string };
  };

  if (!res.ok || json.ok === false) {
    throw new Error(json.error?.message || `Request failed (${res.status})`);
  }

  return {
    data: (json.data !== undefined ? json.data : (json as unknown as T)),
    latencyMs: elapsed,
    cacheStatus,
  };
}

export function subscribeEvents(handlers: {
  onStateChange: () => void;
  onProgress: (payload: unknown) => void;
}): () => void {
  const token = getStudioToken();
  const es = new EventSource(`/api/events?token=${encodeURIComponent(token)}`);

  const stateEvents = [
    "case_updated",
    "rule_distilled",
    "rule_backtested",
    "rule_committed",
    "rule_archived",
    "gate_compiled",
    "runs_changed",
    "session_changed",
  ];

  for (const evName of stateEvents) {
    es.addEventListener(evName, () => handlers.onStateChange());
  }

  es.addEventListener("task_progress", (ev: MessageEvent) => {
    try {
      const parsed = JSON.parse(ev.data) as { payload?: unknown };
      if (parsed.payload) handlers.onProgress(parsed.payload);
    } catch {
      // Ignore malformed SSE frame
    }
  });

  return () => es.close();
}
