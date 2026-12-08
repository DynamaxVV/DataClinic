import { DurableObject } from "cloudflare:workers";

const PORT = 8080;
const INACTIVITY_TIMEOUT_MS = 10 * 60 * 1000;
const READY_ATTEMPTS = 120;
const READY_INTERVAL_MS = 1000;

/**
 * One shared Studio process. The page token and in-memory workspace live in
 * that process, so every HTTP request — including SSE — must hit this instance.
 * Disk is ephemeral: sleep wipes uploads. Do not upload sensitive tables.
 */
export class StudioContainer extends DurableObject<Env> {
  private starting: Promise<void> | undefined;
  private monitoring: Promise<void> | undefined;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const container = ctx.container;
    if (container?.running) {
      void ctx.blockConcurrencyWhile(() => container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS));
      this.observeExit();
    }
  }

  async fetch(request: Request): Promise<Response> {
    try {
      this.starting ??= this.startAndWaitForPort().finally(() => {
        this.starting = undefined;
      });
      await this.starting;
    } catch (error) {
      console.error(
        JSON.stringify({
          event: "studio_container_not_ready",
          message: error instanceof Error ? error.message : String(error),
        }),
      );
      return Response.json(
        {
          ok: false,
          error: {
            code: "CONTAINER_STARTING",
            message: "Studio container is still starting. Retry in a few seconds.",
          },
        },
        { status: 503, headers: { "retry-after": "15", "cache-control": "no-store" } },
      );
    }

    const incoming = new URL(request.url);
    const url = new URL(request.url);
    url.protocol = "http:";
    url.host = "container";

    const headers = new Headers(request.headers);
    headers.delete("host");
    // Overwrite any client-supplied forwarding headers. The container trusts these
    // only while DATACLINIC_PUBLIC=1, and browsers cannot set them on a cross-site fetch.
    headers.set("x-forwarded-host", incoming.hostname);
    headers.set("x-forwarded-proto", incoming.protocol === "https:" ? "https" : "http");

    const init: RequestInit & { duplex?: "half" } = {
      method: request.method,
      headers,
      redirect: "manual",
    };
    if (request.method !== "GET" && request.method !== "HEAD" && request.body) {
      init.body = request.body;
      init.duplex = "half";
    }
    const forwarded = new Request(url, init);
    return this.ctx.container!.getTcpPort(PORT).fetch(forwarded);
  }

  private async startAndWaitForPort(): Promise<void> {
    const container = this.ctx.container;
    if (!container) {
      throw new Error("Durable Object has no container binding");
    }
    if (!container.running) {
      container.start({
        image: container.images.base,
        instance: "standard-1",
        enableInternet: false,
        env: {
          HOST: "0.0.0.0",
          PORT: String(PORT),
          DATACLINIC_PUBLIC: "1",
          DATACLINIC_PUBLIC_ORIGINS:
            this.env.DATACLINIC_PUBLIC_ORIGINS ||
            "https://dataclinic.dynamaxvv.me,https://dataclinic.dynamaxvv.workers.dev",
          DATACLINIC_CACHE_DIR: "/tmp/dataclinic-cache",
          DATACLINIC_RUNS_DIR: "/tmp/dataclinic-runs",
          XDG_CACHE_HOME: "/tmp/dataclinic-xdg-cache",
        },
      });
    }
    this.observeExit();
    await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);

    const port = container.getTcpPort(PORT);
    for (let attempt = 0; attempt < READY_ATTEMPTS; attempt += 1) {
      try {
        const response = await port.fetch("http://container/health", {
          signal: AbortSignal.timeout(1000),
        });
        await response.body?.cancel();
        if (response.ok) return;
      } catch {
        // The Node server is still importing the engine. Retry the probe only.
      }
      await scheduler.wait(READY_INTERVAL_MS);
    }
    throw new Error("Studio container did not become ready on port 8080");
  }

  private observeExit(): void {
    if (this.monitoring || !this.ctx.container) return;
    this.monitoring = this.ctx.container
      .monitor()
      .then(() => {
        console.log(JSON.stringify({ event: "studio_container_exit", status: "clean" }));
      })
      .catch((error: unknown) => {
        console.error(
          JSON.stringify({
            event: "studio_container_exit",
            status: "error",
            message: error instanceof Error ? error.message : String(error),
          }),
        );
      })
      .finally(() => {
        this.monitoring = undefined;
      });
    this.ctx.waitUntil(this.monitoring);
  }
}

export default {
  async fetch(request, env): Promise<Response> {
    return env.STUDIO_CONTAINER.getByName("studio").fetch(request);
  },
} satisfies ExportedHandler<Env>;
