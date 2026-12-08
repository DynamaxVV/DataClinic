import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { REPO_ROOT, ensureRuntimeDirs, parseCliConfig } from "../studio-next/server/config.js";
import { isAllowedOrigin, verifyApiSecurity } from "../studio-next/server/middleware/security.js";

const ENV_KEYS = [
  "HOST",
  "PORT",
  "STUDIO_NEXT_PORT",
  "DATACLINIC_PUBLIC",
  "DATACLINIC_PUBLIC_ORIGINS",
  "DATACLINIC_RUNS_DIR",
  "DATACLINIC_CACHE_DIR",
  "CRAFT_CACHE_ROOT",
  "XDG_CACHE_HOME",
] as const;

function withEnv(patch: Record<string, string | undefined>, fn: () => void): void {
  const saved = new Map<string, string | undefined>();
  for (const key of ENV_KEYS) saved.set(key, process.env[key]);
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function mockRes(): { status: () => number; body: () => string; res: ServerResponse } {
  let status = 0;
  let body = "";
  const res = {
    writeHead(code: number) {
      status = code;
    },
    end(chunk?: string) {
      if (chunk) body += chunk;
    },
  };
  return { status: () => status, body: () => body, res: res as unknown as ServerResponse };
}

function mockReq(headers: Record<string, string>, method = "POST"): IncomingMessage {
  return { headers, method } as unknown as IncomingMessage;
}

describe("studio-next public host", { concurrency: 1 }, () => {
test("local defaults stay on loopback and reject public origins", () => {
  withEnv(
    {
      HOST: undefined,
      PORT: undefined,
      STUDIO_NEXT_PORT: undefined,
      DATACLINIC_PUBLIC: undefined,
      DATACLINIC_PUBLIC_ORIGINS: undefined,
      DATACLINIC_RUNS_DIR: undefined,
      DATACLINIC_CACHE_DIR: undefined,
      CRAFT_CACHE_ROOT: undefined,
      XDG_CACHE_HOME: undefined,
    },
    () => {
      const config = parseCliConfig([]);
      assert.equal(config.host, "127.0.0.1");
      assert.equal(config.port, 4318);
      assert.equal(config.publicMode, false);
      assert.deepEqual(config.publicOrigins, []);
      assert.equal(config.runsDir, path.resolve(REPO_ROOT, "runs"));

      const beforeCache = process.env.DATACLINIC_CACHE_DIR;
      ensureRuntimeDirs(config);
      assert.equal(process.env.DATACLINIC_CACHE_DIR, beforeCache);

      assert.equal(isAllowedOrigin(undefined), true);
      assert.equal(isAllowedOrigin("http://127.0.0.1:4318"), true);
      assert.equal(isAllowedOrigin("http://localhost:4318"), true);
      assert.equal(isAllowedOrigin("https://dataclinic.dynamaxvv.me"), false);
      assert.equal(isAllowedOrigin("https://evil.example"), false);

      const denied = mockRes();
      const ok = verifyApiSecurity(
        mockReq({ origin: "https://dataclinic.dynamaxvv.me", "x-studio-token": "secret" }),
        denied.res,
        "secret",
        new URL("http://127.0.0.1/api/state"),
      );
      assert.equal(ok, false);
      assert.equal(denied.status(), 403);

      const missingToken = mockRes();
      const noToken = verifyApiSecurity(
        mockReq({}),
        missingToken.res,
        "secret",
        new URL("http://127.0.0.1/api/state"),
      );
      assert.equal(noToken, false);
      assert.equal(missingToken.status(), 401);
    },
  );
});

test("HOST, PORT, and DATACLINIC_PUBLIC select a container bind without inventing an API key", () => {
  withEnv(
    {
      HOST: undefined,
      PORT: "8080",
      STUDIO_NEXT_PORT: "4318",
      DATACLINIC_PUBLIC: undefined,
      DATACLINIC_PUBLIC_ORIGINS: undefined,
      DATACLINIC_RUNS_DIR: undefined,
    },
    () => {
      const platform = parseCliConfig([]);
      assert.equal(platform.host, "0.0.0.0");
      assert.equal(platform.port, 8080);
      assert.equal(platform.publicMode, false);
      assert.equal(platform.runsDir, path.resolve(REPO_ROOT, "runs"));
    },
  );

  withEnv(
    {
      HOST: "0.0.0.0",
      PORT: undefined,
      STUDIO_NEXT_PORT: "4400",
      DATACLINIC_PUBLIC: "1",
      DATACLINIC_PUBLIC_ORIGINS: "https://dataclinic.dynamaxvv.me, https://dataclinic.dynamaxvv.workers.dev, *",
      DATACLINIC_RUNS_DIR: undefined,
      DATACLINIC_CACHE_DIR: undefined,
      CRAFT_CACHE_ROOT: undefined,
      XDG_CACHE_HOME: undefined,
    },
    () => {
      const config = parseCliConfig([]);
      assert.equal(config.host, "0.0.0.0");
      assert.equal(config.port, 4400);
      assert.equal(config.publicMode, true);
      assert.deepEqual(config.publicOrigins, [
        "https://dataclinic.dynamaxvv.me",
        "https://dataclinic.dynamaxvv.workers.dev",
      ]);
      assert.equal(config.runsDir, path.join(os.tmpdir(), "dataclinic-runs"));
      assert.equal(process.env.DATACLINIC_API_KEY, undefined);

      const overridden = parseCliConfig(["--host", "127.0.0.1", "--port", "9", "--runs-dir", os.tmpdir()]);
      assert.equal(overridden.host, "127.0.0.1");
      assert.equal(overridden.port, 9);
      assert.equal(overridden.runsDir, path.resolve(os.tmpdir()));
      assert.equal(overridden.publicMode, true);

      ensureRuntimeDirs(config);
      assert.equal(process.env.DATACLINIC_CACHE_DIR, path.join(os.tmpdir(), "dataclinic-cache"));
      assert.equal(process.env.XDG_CACHE_HOME, path.join(os.tmpdir(), "dataclinic-xdg-cache"));
    },
  );
});

test("configured public origins and the forwarded host pass, and the session token still gates the API", () => {
  const origins = ["https://dataclinic.dynamaxvv.me"];
  assert.equal(isAllowedOrigin("https://dataclinic.dynamaxvv.me", { publicOrigins: origins }), true);
  assert.equal(isAllowedOrigin("http://dataclinic.dynamaxvv.me", { publicOrigins: origins }), false);
  assert.equal(isAllowedOrigin("https://evil.example", { publicOrigins: origins }), false);
  assert.equal(
    isAllowedOrigin("https://dataclinic.dynamaxvv.workers.dev", {
      allowRequestHost: true,
      requestHost: "dataclinic.dynamaxvv.workers.dev",
      requestProto: "https",
    }),
    true,
  );
  assert.equal(
    isAllowedOrigin("http://dataclinic.dynamaxvv.workers.dev", {
      allowRequestHost: true,
      requestHost: "dataclinic.dynamaxvv.workers.dev",
      requestProto: "https",
    }),
    false,
  );
  assert.equal(
    isAllowedOrigin("https://evil.example", {
      allowRequestHost: true,
      requestHost: "dataclinic.dynamaxvv.me",
      requestProto: "https",
    }),
    false,
  );

  const spoofed = mockRes();
  const blocked = verifyApiSecurity(
    mockReq({
      origin: "https://evil.example",
      "x-forwarded-host": "evil.example",
      "x-forwarded-proto": "https",
      "x-studio-token": "secret",
    }),
    spoofed.res,
    "secret",
    new URL("http://container/api/state"),
  );
  assert.equal(blocked, false);
  assert.equal(spoofed.status(), 403);

  const allowed = mockRes();
  const passed = verifyApiSecurity(
    mockReq({
      origin: "https://dataclinic.dynamaxvv.me",
      "x-forwarded-host": "dataclinic.dynamaxvv.me",
      "x-forwarded-proto": "https",
      "x-studio-token": "secret",
    }),
    allowed.res,
    "secret",
    new URL("http://container/api/state"),
    { publicOrigins: origins, allowRequestHost: true },
  );
  assert.equal(passed, true);

  const queryOnly = mockRes();
  const rejectedQuery = verifyApiSecurity(
    mockReq({ origin: "https://dataclinic.dynamaxvv.me" }, "GET"),
    queryOnly.res,
    "secret",
    new URL("http://container/api/state?token=secret"),
    { publicOrigins: origins },
  );
  assert.equal(rejectedQuery, false);
  assert.equal(queryOnly.status(), 401);

  const sse = mockRes();
  const sseOk = verifyApiSecurity(
    mockReq({}, "GET"),
    sse.res,
    "secret",
    new URL("http://container/api/events?token=secret"),
    { allowRequestHost: true },
  );
  assert.equal(sseOk, true);
});
});
