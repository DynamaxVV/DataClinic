import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import vm from "node:vm";

const REPO_ROOT = fs.realpathSync(path.resolve(import.meta.dirname, ".."));
const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "dc-desktop-app-"));

after(() => {
  fs.rmSync(TEST_ROOT, { recursive: true, force: true });
});

const OWNED_TRACKED_FILES = [
  "desktop/macos/DataClinicApp.swift",
  "desktop/macos/gen-icon.swift",
  "desktop/windows/Launch-DataClinic.bat",
  "desktop/windows/launch-dataclinic.ps1",
  "desktop/README.md",
  "scripts/build-macos-app.sh",
  "studio-next/desktop/macos/DataClinicNextApp.swift",
  "studio-next/scripts/build-macos-app.sh",
  "package.json",
  "tests/desktop-app.test.ts",
] as const;

const PERSONAL_HOME_PATH_RE = /\/Users\/[A-Za-z0-9._-]+/;

/**
 * Lightweight PowerShell lexer check for balanced delimiters and quotes,
 * used on platforms where `pwsh` is not installed.
 */
function assertPowerShellDelimitersBalanced(source: string): void {
  const stack: string[] = [];
  const pairs: Record<string, string> = { "{": "}", "(": ")", "[": "]" };
  const closers = new Set(["}", ")", "]"]);
  let inSingle = false;
  let inDouble = false;
  let inComment = false;

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]!;
    const next = source[i + 1];

    if (inComment) {
      if (ch === "\n") inComment = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        if (next === "'") {
          i += 1; // Escaped single quote inside single-quoted string
        } else {
          inSingle = false;
        }
      }
      continue;
    }
    if (inDouble) {
      if (ch === "`" && next !== undefined) {
        i += 1; // Backtick escape in PowerShell double-quoted string
        continue;
      }
      if (ch === '"') {
        inDouble = false;
      }
      continue;
    }

    if (ch === "#") {
      inComment = true;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch in pairs) {
      stack.push(pairs[ch]!);
    } else if (closers.has(ch)) {
      const expected = stack.pop();
      assert.equal(ch, expected, `Unbalanced PowerShell delimiter '${ch}' at offset ${i}`);
    }
  }

  assert.equal(inSingle, false, "Unclosed single-quoted string in PowerShell script");
  assert.equal(inDouble, false, "Unclosed double-quoted string in PowerShell script");
  assert.deepEqual(stack, [], `Unclosed PowerShell delimiters remaining: ${stack.join("")}`);
}

describe("DataClinic desktop workbench packaging & contracts", () => {
  it("contains zero hardcoded macOS user home paths in any tracked desktop file", () => {
    for (const relPath of OWNED_TRACKED_FILES) {
      const absPath = path.join(REPO_ROOT, relPath);
      const content = fs.readFileSync(absPath, "utf8");
      assert.equal(
        PERSONAL_HOME_PATH_RE.test(content),
        false,
        `Tracked file ${relPath} must not hardcode a personal macOS user path`,
      );
    }
  });

  it("routes the default macOS npm scripts to DataClinic Next", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as {
      name: string;
      scripts: Record<string, string>;
    };
    assert.equal(pkg.name, "dataclinic");
    assert.equal(pkg.scripts["desktop:build"], "bash scripts/build-macos-app.sh --next");
    assert.equal(pkg.scripts["desktop:open"], "bash scripts/build-macos-app.sh --next --open");
  });

  it("uses identical loopback URL parsing regex in macOS Swift and Windows PowerShell launchers", () => {
    const swiftSrc = fs.readFileSync(path.join(REPO_ROOT, "desktop/macos/DataClinicApp.swift"), "utf8");
    const psSrc = fs.readFileSync(path.join(REPO_ROOT, "desktop/windows/launch-dataclinic.ps1"), "utf8");

    const swiftMatch = swiftSrc.match(/listeningPattern\s*=\s*#"([^"]+)"#/);
    const psMatch = psSrc.match(/\$ListeningRegex\s*=\s*'([^']+)'/);
    assert.ok(swiftMatch?.[1], "Swift source must define listeningPattern");
    assert.ok(psMatch?.[1], "PowerShell source must define $ListeningRegex");

    const nextSwiftSrc = fs.readFileSync(path.join(REPO_ROOT, "studio-next/desktop/macos/DataClinicNextApp.swift"), "utf8");
    const nextSwiftMatch = nextSwiftSrc.match(/listeningPattern\s*=\s*#"([^"]+)"#/);
    assert.ok(nextSwiftMatch?.[1], "DataClinicNextApp.swift must define listeningPattern");

    const expectedPattern = "DataClinic Studio Next listening on (http://127\\.0\\.0\\.1:\\d+)";
    assert.equal(swiftMatch[1], expectedPattern);
    assert.equal(nextSwiftMatch[1], expectedPattern);
    assert.equal(psMatch[1], expectedPattern);

    const re = new RegExp(swiftMatch[1]);
    assert.equal(
      re.exec("DataClinic Studio Next listening on http://127.0.0.1:54245")?.[1],
      "http://127.0.0.1:54245",
    );
    assert.equal(
      re.exec("DataClinic Studio Next listening on http://127.0.0.1:8765")?.[1],
      "http://127.0.0.1:8765",
    );

    const rejectedLines = [
      "DataClinic Studio Next listening on http://0.0.0.0:8765",
      "DataClinic Studio Next listening on http://localhost:8765",
      "DataClinic Studio Next listening on https://127.0.0.1:8765",
      "DataClinic Studio Next listening on http://example.com:8765",
      "DataClinic Studio Next listening on http://127.0.0.1:abc",
      "DataClinic Studio Next listening on http://127.0.0.1",
    ];
    for (const line of rejectedLines) {
      assert.equal(re.exec(line), null, `Loopback regex must reject: ${line}`);
    }
  });

  it("validates Windows batch and PowerShell desktop launchers", () => {
    const batSrc = fs.readFileSync(path.join(REPO_ROOT, "desktop/windows/Launch-DataClinic.bat"), "utf8");
    const psSrc = fs.readFileSync(path.join(REPO_ROOT, "desktop/windows/launch-dataclinic.ps1"), "utf8");

    assert.match(batSrc, /powershell\.exe\s+-NoProfile\s+-ExecutionPolicy\s+Bypass\s+-File\s+"%~dp0launch-dataclinic\.ps1"/i);
    assert.match(psSrc, /--import tsx\/esm studio-next\/server\/index\.ts --port 0 --host 127\.0\.0\.1/);
    assert.match(psSrc, /--app=\$studioUrl/);
    assert.match(psSrc, /--user-data-dir=/);
    assert.match(psSrc, /Format-WindowsArgument/);
    assert.match(psSrc, /Register-EngineEvent\s+-SourceIdentifier\s+PowerShell\.Exiting/);
    assert.match(psSrc, /Unregister-Event\s+-SubscriptionId\s+\$exitEventSub\.Id/);
    assert.match(psSrc, /taskkill\.exe\s+\/PID\s+\$targetPid\s+\/T\s+\/F/);
    assert.match(psSrc, /WaitForExit\(250\)/);
    assert.match(psSrc, /Failed to launch browser window/);
    assert.match(psSrc, /msedge\.exe/);
    assert.match(psSrc, /chrome\.exe/);
    assert.match(psSrc, /finally\s*\{[\s\S]*Stop-StudioProcessTree/);
    assert.match(psSrc, /Remove-Item\s+-LiteralPath\s+\$profileDir/);

    assertPowerShellDelimitersBalanced(psSrc);

    const pwshCheck = spawnSync("pwsh", [
      "-NoProfile",
      "-Command",
      `$errors = $null; [void][System.Management.Automation.Language.Parser]::ParseFile('${path.join(REPO_ROOT, "desktop/windows/launch-dataclinic.ps1")}', [ref]$null, [ref]$errors); if ($errors.Count -gt 0) { $errors | ForEach-Object { Write-Error $_.Message }; exit 1 }`,
    ], { encoding: "utf8" });
    if (pwshCheck.error === undefined) {
      assert.equal(pwshCheck.status, 0, `pwsh AST check failed: ${pwshCheck.stderr}`);
    }
  });

  it("includes required native macOS containment, bridge, menu, and teardown implementations", () => {
    const swiftSrc = fs.readFileSync(path.join(REPO_ROOT, "desktop/macos/DataClinicApp.swift"), "utf8");
    const requiredTokens = [
      "WKNavigationDelegate",
      "WKUIDelegate",
      "WKScriptMessageHandler",
      "WKScriptMessageHandlerWithReply",
      "WKDownloadDelegate",
      "willPerformHTTPRedirection",
      "isAllowedLoopbackHTTPURL",
      "decisionHandler(.cancel)",
      "applicationShouldTerminateAfterLastWindowClosed",
      "applicationShouldTerminate(",
      "applicationWillTerminate",
      "windowShouldClose",
      "McpProcessMonitor",
      "presentTerminationConfirmation",
      "关闭应用会停止本地 Studio 工作台",
      "POSIX_SPAWN_SETPGROUP",
      "struct SemVer",
      "compareSemverDescending",
      "handleProcessExitLocked",
      "terminateProcessGroupLocked",
      "kill(-pgid, SIGTERM)",
      "kill(-pgid, SIGKILL)",
      "dataclinicSaveFile",
      "dataclinicPrint",
      "reader.onload",
      "reader.onerror",
      "reader.onabort",
      "!base64.isEmpty && data.isEmpty",
      "data.write(to: destinationURL, options: .atomic)",
      "presenter-toggle",
      "theme-toggle",
      "NSText.copy",
      "NSText.paste",
      "NSText.cut",
      "NSText.selectAll",
      "NSOpenPanel",
      "NSSavePanel",
      "printOperation(with:",
    ];
    for (const token of requiredTokens) {
      assert.ok(swiftSrc.includes(token), `DataClinicApp.swift must include ${token}`);
    }

    assert.match(swiftSrc, /minimumPreferredMajor = 20/);

    // Guard against the FileReader onloadend-after-onerror 0-byte corruption trap.
    assert.equal(
      swiftSrc.includes("reader.onloadend"),
      false,
      "Save-file bridge must use reader.onload + reader.onerror (not reader.onloadend)",
    );

    // Ensure the save confirmation toast only runs after atomic write succeeds.
    const writeIdx = swiftSrc.indexOf("try data.write(to: destinationURL, options: .atomic)");
    const toastIdx = swiftSrc.indexOf("self.toastView.showSavedFile(destinationURL)", writeIdx);
    assert.ok(writeIdx > 0 && toastIdx > writeIdx, "toastView.showSavedFile must occur strictly after atomic write");

    // Ensure abnormal exit handler invokes process-group cleanup.
    const exitHandlerMatch = swiftSrc.match(
      /private func handleProcessExitLocked[\s\S]*?terminateProcessGroupLocked\([\s\S]*?pgid:\s*pgid/,
    );
    assert.ok(exitHandlerMatch, "handleProcessExitLocked must clean up the entire process group (-pgid)");

    // Ensure DataClinicNextApp.swift maintains identical native bridge, SemVer, and -pgid teardown contracts.
    const nextSwiftSrc = fs.readFileSync(
      path.join(REPO_ROOT, "studio-next/desktop/macos/DataClinicNextApp.swift"),
      "utf8",
    );
    for (const token of requiredTokens) {
      assert.ok(nextSwiftSrc.includes(token), `DataClinicNextApp.swift must include ${token}`);
    }
    assert.match(nextSwiftSrc, /minimumPreferredMajor = 22/);
    assert.equal(
      nextSwiftSrc.includes("reader.onloadend"),
      false,
      "DataClinicNextApp.swift save-file bridge must not use reader.onloadend",
    );
  });

  it("executes the injected JS save-file bridge cleanly for success, cancel, native error, and FileReader.onerror", async () => {
    const swiftSrc = fs.readFileSync(path.join(REPO_ROOT, "desktop/macos/DataClinicApp.swift"), "utf8");
    const scriptMatch = swiftSrc.match(/private static let nativeBridgeScript = """\n([\s\S]*?)\n\s*"""/);
    assert.ok(scriptMatch?.[1], "DataClinicApp.swift must define nativeBridgeScript");
    const bridgeJs = scriptMatch[1];

    interface BridgeHarnessOptions {
      blobSize: number;
      readerMode: "ok" | "error_then_loadend" | "abort_then_loadend" | "empty_data_url";
      dataUrl?: string;
      directBlob?: boolean;
      postHandler: (payload: Record<string, unknown>) => unknown;
    }

    async function runBridgeScenario(opts: BridgeHarnessOptions) {
      const posted: Array<Record<string, unknown>> = [];
      const dispatched: Array<unknown> = [];
      const revokedUrls: string[] = [];
      let origClickCalls = 0;
      let fileReaderConstructed = 0;
      let resolveFetch!: (val: unknown) => void;
      const fetchGate = new Promise((resolve) => {
        resolveFetch = resolve;
      });

      class FakeAnchor {
        attrs: Record<string, string> = {};
        download = "";
        href = "";
        hasAttribute(name: string) {
          return Object.prototype.hasOwnProperty.call(this.attrs, name);
        }
        getAttribute(name: string) {
          return this.attrs[name] ?? null;
        }
        click() {
          origClickCalls += 1;
        }
      }

      class FakeFileReader {
        result: string | null = null;
        error: Error | null = null;
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        onabort: (() => void) | null = null;
        onloadend: (() => void) | null = null;

        constructor() {
          fileReaderConstructed += 1;
        }

        readAsDataURL(_blob: unknown) {
          queueMicrotask(() => {
            if (opts.readerMode === "ok") {
              this.result = opts.dataUrl ?? "data:text/plain;base64,SGVsbG8=";
              this.onload?.();
              this.onloadend?.();
            } else if (opts.readerMode === "empty_data_url") {
              this.result = "data:application/octet-stream;base64,";
              this.onload?.();
              this.onloadend?.();
            } else if (opts.readerMode === "error_then_loadend") {
              this.error = new Error("Simulated FileReader I/O failure");
              this.result = null;
              this.onerror?.();
              this.onloadend?.();
            } else if (opts.readerMode === "abort_then_loadend") {
              this.result = null;
              this.onabort?.();
              this.onloadend?.();
            }
          });
        }
      }

      const sandboxWindow: Record<string, unknown> = {
        dispatchEvent(ev: { detail?: unknown }) {
          dispatched.push(ev.detail);
        },
        webkit: {
          messageHandlers: {
            dataclinicSaveFile: {
              postMessage(payload: Record<string, unknown>) {
                posted.push(payload);
                return opts.postHandler(payload);
              },
            },
            dataclinicPrint: {
              postMessage() {},
            },
          },
        },
      };

      const sandbox: Record<string, unknown> = {
        window: sandboxWindow,
        HTMLAnchorElement: FakeAnchor,
        FileReader: FakeFileReader,
        CustomEvent: class {
          type: string;
          detail: unknown;
          constructor(type: string, init?: { detail?: unknown }) {
            this.type = type;
            this.detail = init?.detail;
          }
        },
        URL: {
          revokeObjectURL(url: string) {
            revokedUrls.push(url);
          },
        },
        fetch(_href: string) {
          return fetchGate;
        },
      };

      vm.runInNewContext(bridgeJs, sandbox);

      const anchor = new FakeAnchor();
      anchor.attrs.download = "replay.html";
      anchor.download = "replay.html";
      anchor.href = "blob:http://127.0.0.1:54321/test-blob";
      let lastPromise: Promise<unknown>;
      if (opts.directBlob) {
        const directSave = sandboxWindow.__dataclinicSaveBlob as (
          blob: { size: number },
          filename: string,
        ) => Promise<unknown>;
        assert.equal(typeof directSave, "function");
        lastPromise = directSave({ size: opts.blobSize }, "replay.html");
      } else {
        anchor.click();

        // Calling revokeObjectURL right after a.click() must defer until fetch completes.
        (sandbox.URL as { revokeObjectURL: (u: string) => void }).revokeObjectURL(anchor.href);
        assert.deepEqual(revokedUrls, [], "revokeObjectURL must defer while blob fetch is in flight");

        resolveFetch({
          ok: true,
          status: 200,
          blob: async () => ({ size: opts.blobSize }),
        });
        lastPromise = sandboxWindow.__dataclinicLastSavePromise as Promise<unknown>;
        assert.ok(lastPromise, "Bridge must expose awaitable __dataclinicLastSavePromise");
      }
      const result = await lastPromise;

      return {
        posted: JSON.parse(JSON.stringify(posted)) as Array<Record<string, unknown>>,
        dispatched: JSON.parse(JSON.stringify(dispatched)) as Array<unknown>,
        revokedUrls,
        origClickCalls,
        fileReaderConstructed,
        result: JSON.parse(JSON.stringify(result)) as unknown,
      };
    }

    // 1. Successful blob save with deferred revokeObjectURL
    const okRun = await runBridgeScenario({
      blobSize: 5,
      readerMode: "ok",
      dataUrl: "data:text/plain;base64,SGVsbG8=",
      postHandler: () => Promise.resolve({ status: "saved", filename: "replay.html", bytes: 5 }),
    });
    assert.equal(okRun.origClickCalls, 0);
    assert.deepEqual(okRun.posted, [{ filename: "replay.html", base64: "SGVsbG8=", byteLength: 5 }]);
    assert.deepEqual(okRun.result, { status: "saved", filename: "replay.html", bytes: 5 });
    assert.deepEqual(okRun.dispatched, [{ status: "saved", filename: "replay.html", bytes: 5 }]);
    assert.deepEqual(okRun.revokedUrls, ["blob:http://127.0.0.1:54321/test-blob"]);

    // 2. FileReader.onerror followed by onloadend must report READ_FAILED once and NEVER send empty base64
    const errRun = await runBridgeScenario({
      blobSize: 128,
      readerMode: "error_then_loadend",
      postHandler: () => Promise.reject(new Error("读取导出文件失败")),
    });
    assert.deepEqual(errRun.posted, [{ filename: "replay.html", error: "READ_FAILED" }]);
    assert.deepEqual(errRun.result, { status: "error", filename: "replay.html", error: "READ_FAILED" });

    // 3. FileReader.onabort followed by onloadend must report READ_ABORTED once and NEVER send empty base64
    const abortRun = await runBridgeScenario({
      blobSize: 128,
      readerMode: "abort_then_loadend",
      postHandler: () => Promise.reject(new Error("读取中断")),
    });
    assert.deepEqual(abortRun.posted, [{ filename: "replay.html", error: "READ_ABORTED" }]);
    assert.deepEqual(abortRun.result, { status: "error", filename: "replay.html", error: "READ_ABORTED" });

    // 4. Non-empty blob yielding empty base64 payload must fail with READ_EMPTY_PAYLOAD
    const emptyPayloadRun = await runBridgeScenario({
      blobSize: 64,
      readerMode: "empty_data_url",
      postHandler: () => Promise.reject(new Error("空载荷")),
    });
    assert.deepEqual(emptyPayloadRun.posted, [{ filename: "replay.html", error: "READ_EMPTY_PAYLOAD" }]);

    // 5. File exceeding 100 MB limit fails cleanly before constructing FileReader
    const largeRun = await runBridgeScenario({
      blobSize: 100 * 1024 * 1024 + 1,
      readerMode: "ok",
      postHandler: () => Promise.reject(new Error("FILE_TOO_LARGE")),
    });
    assert.equal(largeRun.fileReaderConstructed, 0);
    assert.deepEqual(largeRun.posted, [{ filename: "replay.html", error: "FILE_TOO_LARGE" }]);

    // 6. User cancels NSSavePanel -> resolves cleanly with status=cancelled
    const cancelRun = await runBridgeScenario({
      blobSize: 5,
      readerMode: "ok",
      postHandler: () => Promise.resolve({ status: "cancelled", filename: "replay.html" }),
    });
    assert.deepEqual(cancelRun.result, { status: "cancelled", filename: "replay.html" });

    // 7. Native write failure rejects postMessage -> resolves error cleanly without double-posting
    const writeErrRun = await runBridgeScenario({
      blobSize: 5,
      readerMode: "ok",
      postHandler: () => Promise.reject(new Error("Disk full")),
    });
    assert.equal(writeErrRun.posted.length, 1, "Native error must not trigger a duplicate postMessage");
    assert.deepEqual(writeErrRun.result, { status: "error", filename: "replay.html", error: "Disk full" });

    // 8. Direct Blob handoff avoids fetching blob: URLs, which WKWebView can reject under
    // the Studio page's connect-src CSP before the native save bridge can read the file.
    const directRun = await runBridgeScenario({
      blobSize: 5,
      readerMode: "ok",
      dataUrl: "data:text/plain;base64,SGVsbG8=",
      directBlob: true,
      postHandler: () => Promise.resolve({ status: "saved", filename: "replay.html", bytes: 5 }),
    });
    assert.equal(directRun.origClickCalls, 0);
    assert.deepEqual(directRun.revokedUrls, []);
    assert.equal(directRun.fileReaderConstructed, 1);
    assert.deepEqual(directRun.posted, [{ filename: "replay.html", base64: "SGVsbG8=", byteLength: 5 }]);
    assert.deepEqual(directRun.result, { status: "saved", filename: "replay.html", bytes: 5 });
  });

  it("verifies real macOS Swift SemVer Node discovery, loopback redirect guard, and abnormal-exit process-group cleanup", {
    skip: process.platform !== "darwin",
  }, () => {
    const swiftSrc = fs.readFileSync(path.join(REPO_ROOT, "desktop/macos/DataClinicApp.swift"), "utf8");
    const entryMarker = "// MARK: - Entry Point";
    const entryIdx = swiftSrc.indexOf(entryMarker);
    assert.ok(entryIdx > 0, "DataClinicApp.swift must contain entry point marker");

    // Expose internal helpers in an isolated temp harness without modifying tracked source.
    const libSource = swiftSrc
      .slice(0, entryIdx)
      .replace("private enum StudioOriginGuard", "enum StudioOriginGuard")
      .replace("private enum NodeDiscovery", "enum NodeDiscovery")
      .replace("private final class StudioProcessManager", "final class StudioProcessManager");

    const harnessDriver = `
import Foundation

func expect(_ condition: Bool, _ message: String) {
    if !condition {
        fputs("ASSERTION FAILED: \\(message)\\n", stderr)
        exit(1)
    }
}

func makeExecutableStub(at path: String, content: String = "#!/bin/sh\\nexit 0\\n") throws {
    let url = URL(fileURLWithPath: path)
    try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
    try content.write(to: url, atomically: true, encoding: .utf8)
    try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: path)
}

func isPidAlive(_ pid: pid_t) -> Bool {
    if kill(pid, 0) == 0 { return true }
    return errno == EPERM
}

func waitForPidFile(_ url: URL, timeout: TimeInterval = 5.0) -> pid_t? {
    let deadline = Date().addingTimeInterval(timeout)
    while Date() < deadline {
        if let raw = try? String(contentsOf: url, encoding: .utf8) {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if let pid = pid_t(trimmed), pid > 0 {
                return pid
            }
        }
        usleep(20_000)
    }
    return nil
}

let tempRoot = URL(fileURLWithPath: ProcessInfo.processInfo.arguments[1], isDirectory: true)

// 1. SemVer numeric sorting & Node >= 20 preference
do {
    let homeA = tempRoot.appendingPathComponent("home-a", isDirectory: true)
    for ver in ["v9.11.2", "v18.20.4", "v22.14.0", "v24.2.0-rc.1", "v24.2.0", "default"] {
        try makeExecutableStub(at: homeA.appendingPathComponent(".nvm/versions/node/\\(ver)/bin/node").path)
    }
    let bestA = NodeDiscovery.discoverVersionedNode(homeDirectory: homeA)
    expect(bestA?.version == NodeDiscovery.SemVer(parsing: "v24.2.0"),
           "Expected v24.2.0 to beat v9.11.2 and v24.2.0-rc.1, got \\(String(describing: bestA))")

    // nvm has only Node 18 (< 20), fnm has v9.11.2 and v20.11.1 (>= 20): must prefer fnm v20.11.1
    let homeB = tempRoot.appendingPathComponent("home-b", isDirectory: true)
    try makeExecutableStub(at: homeB.appendingPathComponent(".nvm/versions/node/v18.20.4/bin/node").path)
    try makeExecutableStub(at: homeB.appendingPathComponent(".fnm/node-versions/v9.11.2/installation/bin/node").path)
    try makeExecutableStub(at: homeB.appendingPathComponent(".fnm/node-versions/v20.11.1/installation/bin/node").path)
    let bestB = NodeDiscovery.discoverVersionedNode(homeDirectory: homeB)
    expect(bestB?.version == NodeDiscovery.SemVer(parsing: "v20.11.1"),
           "Expected fnm v20.11.1 (>=20) to beat nvm v18.20.4 and v9.11.2, got \\(String(describing: bestB))")

    // Only legacy versions (< 20): still falls back to numerically highest SemVer (v18.20.4 > v9.11.2)
    let homeC = tempRoot.appendingPathComponent("home-c", isDirectory: true)
    try makeExecutableStub(at: homeC.appendingPathComponent(".nvm/versions/node/v9.11.2/bin/node").path)
    try makeExecutableStub(at: homeC.appendingPathComponent(".nvm/versions/node/v18.20.4/bin/node").path)
    let bestC = NodeDiscovery.discoverVersionedNode(homeDirectory: homeC)
    expect(bestC?.version == NodeDiscovery.SemVer(parsing: "v18.20.4"),
           "Expected fallback v18.20.4 to beat v9.11.2, got \\(String(describing: bestC))")
}

// 2. External MCP process detection only matches this repository's stdio MCP commands.
do {
    let monitorRoot = tempRoot.appendingPathComponent("monitor-repo", isDirectory: true)
    try FileManager.default.createDirectory(at: monitorRoot, withIntermediateDirectories: true)
    let psOutput = """
      101 /opt/homebrew/bin/node \\(monitorRoot.path)/dist/src/cli.js mcp --db \\(tempRoot.path)/one.duckdb
      102 /opt/homebrew/bin/node \\(monitorRoot.path)/src/cli.ts mcp --db \\(tempRoot.path)/two.duckdb
      103 /opt/homebrew/bin/node \\(monitorRoot.path)/dist/src/cli.js studio --port 0 --host 127.0.0.1
      104 /opt/homebrew/bin/node \\(monitorRoot.path)-other/dist/src/cli.js mcp --db \\(tempRoot.path)/wrong.duckdb
      105 /bin/ps -axo pid=,command=
    """
    expect(
        McpProcessMonitor.matchingProcessCount(psOutput: psOutput, repoRoot: monitorRoot) == 2,
        "MCP monitor must count only stdio MCP commands belonging to the active repository"
    )
    expect(
        McpProcessMonitor.matchingProcessCount(
            psOutput: "201 /opt/homebrew/bin/node /tmp/other/dist/src/cli.js mcp --db /tmp/x.duckdb",
            repoRoot: monitorRoot
        ) == 0,
        "MCP monitor must ignore processes from other repositories"
    )
}

// 3. Strict loopback redirect containment (backing WKDownloadDelegate.willPerformHTTPRedirection)
do {
    expect(
        StudioOriginGuard.isAllowedLoopbackHTTPURL(URL(string: "http://127.0.0.1:54321/api/export-delivery/download?file=a.csv")!, boundPort: 54321),
        "Same-port 127.0.0.1 HTTP URL must be allowed"
    )
    let rejected = [
        "http://127.0.0.1:9999/api/export",
        "http://localhost:54321/api/export",
        "https://127.0.0.1:54321/api/export",
        "http://example.com:54321/evil",
        "file:///etc/passwd",
        "data:text/plain,evil",
        "blob:http://127.0.0.1:54321/id",
    ]
    for raw in rejected {
        expect(
            !StudioOriginGuard.isAllowedLoopbackHTTPURL(URL(string: raw)!, boundPort: 54321),
            "Redirect guard must reject \\(raw)"
        )
    }
    expect(
        !StudioOriginGuard.isAllowedLoopbackHTTPURL(URL(string: "http://127.0.0.1:54321/")!, boundPort: nil),
        "Redirect guard must reject when boundPort is nil"
    )
}

// 3. Process-group cleanup on abnormal child exit (including SIGTERM-ignoring grandchild) & startup timeout
do {
    // Case A: Parent spawns SIGTERM-ignoring grandchild in same PGID and crashes immediately (exit 2)
    let childPidFileA = tempRoot.appendingPathComponent("grandchild-a.pid")
    let fakeCrashNode = tempRoot.appendingPathComponent("fake-crash-node.sh")
    let crashScript = """
    #!/bin/sh
    /bin/sh -c 'trap "" TERM; echo $$ > "\\(childPidFileA.path)"; exec /bin/sleep 30' &
    i=0
    while [ ! -s "\\(childPidFileA.path)" ] && [ "$i" -lt 100 ]; do
      /bin/sleep 0.02
      i=$((i + 1))
    done
    echo "simulated startup crash" >&2
    exit 2
    """
    try makeExecutableStub(at: fakeCrashNode.path, content: crashScript)

    let mgrA = StudioProcessManager()
    mgrA.graceTimeoutSeconds = 0.25
    let failSemA = DispatchSemaphore(value: 0)
    var failReasonA = ""
    mgrA.onFailure = { reason, _ in
        failReasonA = reason
        failSemA.signal()
    }
    mgrA.start(nodeBinary: fakeCrashNode.path, repoRoot: tempRoot)

    let grandchildA = waitForPidFile(childPidFileA)
    expect(grandchildA != nil, "Fake crash script must record grandchild PID")

    // Pump main runloop briefly so DispatchQueue.main.async delivers onFailure.
    let deadlineA = Date().addingTimeInterval(5.0)
    while failSemA.wait(timeout: .now()) != .success && Date() < deadlineA {
        RunLoop.main.run(until: Date().addingTimeInterval(0.02))
    }
    expect(!failReasonA.isEmpty, "Expected onFailure on abnormal child exit")
    if let gpid = grandchildA {
        defer { _ = kill(gpid, SIGKILL) }
        expect(!isPidAlive(gpid), "SIGTERM-ignoring grandchild (pid=\\(gpid)) must be killed via -pgid on abnormal exit")
    }

    // Case B: Startup timeout cleans up entire process group
    let childPidFileB = tempRoot.appendingPathComponent("grandchild-b.pid")
    let fakeHangNode = tempRoot.appendingPathComponent("fake-hang-node.sh")
    let hangScript = """
    #!/bin/sh
    /bin/sh -c 'echo $$ > "\\(childPidFileB.path)"; exec /bin/sleep 30' &
    exec /bin/sleep 30
    """
    try makeExecutableStub(at: fakeHangNode.path, content: hangScript)

    let mgrB = StudioProcessManager()
    mgrB.bootTimeoutSeconds = 1
    mgrB.graceTimeoutSeconds = 0.25
    let failSemB = DispatchSemaphore(value: 0)
    var failReasonB = ""
    mgrB.onFailure = { reason, _ in
        failReasonB = reason
        failSemB.signal()
    }
    mgrB.start(nodeBinary: fakeHangNode.path, repoRoot: tempRoot)

    let grandchildB = waitForPidFile(childPidFileB)
    expect(grandchildB != nil, "Fake hang script must record grandchild PID")

    let deadlineB = Date().addingTimeInterval(5.0)
    while failSemB.wait(timeout: .now()) != .success && Date() < deadlineB {
        RunLoop.main.run(until: Date().addingTimeInterval(0.02))
    }
    expect(failReasonB.contains("超时"), "Expected startup timeout failure, got \\(failReasonB)")
    if let gpid = grandchildB {
        defer { _ = kill(gpid, SIGKILL) }
        expect(!isPidAlive(gpid), "Grandchild (pid=\\(gpid)) must be killed via -pgid on startup timeout")
    }
}

// 4. Out-of-repo CFURL-bridged Bundle URL ancestor walk terminates cleanly at /
do {
    let fakeAppURL = NSURL(fileURLWithPath: "/Applications/DataClinic.app", isDirectory: true) as URL
    let ancestors = RepoDiscovery.ancestorDirectories(startingFrom: fakeAppURL).map(\\.path)
    expect(
        ancestors == ["/Applications", "/"],
        "CFURL-bridged bundle ancestor walk must stop at /, got \\(ancestors)"
    )

    if let installedBundle = Bundle(path: "/Applications/DataClinic.app") {
        let installedAncestors = RepoDiscovery.ancestorDirectories(startingFrom: installedBundle.bundleURL).map(\\.path)
        expect(
            installedAncestors == ["/Applications", "/"],
            "Real Bundle(path:) ancestor walk must stop at /, got \\(installedAncestors)"
        )
    }

    let rootAncestors = RepoDiscovery.ancestorDirectories(startingFrom: URL(fileURLWithPath: "/")).map(\\.path)
    expect(
        rootAncestors == ["/"],
        "Root ancestor walk must terminate immediately at /, got \\(rootAncestors)"
    )
}

print("SWIFT_HARNESS_OK")
`;

    const harnessSwiftPath = path.join(TEST_ROOT, "desktop-harness.swift");
    const harnessBinPath = path.join(TEST_ROOT, "desktop-harness");
    const harnessDataDir = path.join(TEST_ROOT, "swift-harness-data");
    fs.mkdirSync(harnessDataDir, { recursive: true });
    fs.writeFileSync(harnessSwiftPath, `${libSource}\n${harnessDriver}`, "utf8");

    const arch = process.arch === "arm64" ? "arm64" : "x86_64";
    const compile = spawnSync(
      "swiftc",
      [
        "-target",
        `${arch}-apple-macosx12.0`,
        "-framework",
        "Cocoa",
        "-framework",
        "WebKit",
        harnessSwiftPath,
        "-o",
        harnessBinPath,
      ],
      { encoding: "utf8", timeout: 120_000 },
    );
    assert.equal(
      compile.status,
      0,
      `Swift harness compile failed:\nSTDOUT:\n${compile.stdout}\nSTDERR:\n${compile.stderr}`,
    );

    const run = spawnSync(harnessBinPath, [harnessDataDir], {
      encoding: "utf8",
      timeout: 30_000,
      env: { ...process.env, NVM_DIR: "", FNM_DIR: "" },
    });
    assert.equal(
      run.status,
      0,
      `Swift harness execution failed (status=${run.status}):\nSTDOUT:\n${run.stdout}\nSTDERR:\n${run.stderr}`,
    );
    assert.match(run.stdout, /SWIFT_HARNESS_OK/);
  });

  it("compiles and signs a valid macOS .app bundle into an isolated temp directory with zero Swift warnings", {
    skip: process.platform !== "darwin",
  }, () => {
    const tmpApp = path.join(TEST_ROOT, "DataClinic.app");
    const build = spawnSync(
      "bash",
      [path.join(REPO_ROOT, "scripts/build-macos-app.sh"), "--out", tmpApp],
      { cwd: REPO_ROOT, encoding: "utf8", timeout: 120_000 },
    );

    assert.equal(
      build.status,
      0,
      `build-macos-app.sh failed (status=${build.status}):\nSTDOUT:\n${build.stdout}\nSTDERR:\n${build.stderr}`,
    );

    const combinedOutput = `${build.stdout}\n${build.stderr}`;
    assert.equal(
      /(?:^|\n).*\b(?:warning|error):/i.test(combinedOutput),
      false,
      `Expected zero Swift compiler warnings/errors, got:\n${combinedOutput}`,
    );

    // 1. Info.plist lint & contents
    const plistPath = path.join(tmpApp, "Contents/Info.plist");
    assert.ok(fs.existsSync(plistPath), "Info.plist must exist");
    const lint = spawnSync("plutil", ["-lint", plistPath], { encoding: "utf8" });
    assert.equal(lint.status, 0, `plutil -lint failed: ${lint.stdout} ${lint.stderr}`);

    const plistJsonRes = spawnSync("plutil", ["-convert", "json", "-o", "-", plistPath], { encoding: "utf8" });
    assert.equal(plistJsonRes.status, 0, `plutil JSON conversion failed: ${plistJsonRes.stderr}`);
    const plist = JSON.parse(plistJsonRes.stdout) as Record<string, unknown>;
    assert.equal(plist.CFBundleIdentifier, "io.dataclinic.studio");
    assert.equal(plist.CFBundleExecutable, "DataClinic");
    assert.equal(plist.CFBundleIconFile, "AppIcon");
    assert.equal(plist.CFBundlePackageType, "APPL");
    assert.equal(plist.LSMinimumSystemVersion, "12.0");
    assert.equal(plist.NSHighResolutionCapable, true);
    assert.equal(plist.DataClinicRepoRoot, REPO_ROOT);
    assert.deepEqual(plist.NSAppTransportSecurity, { NSAllowsLocalNetworking: true });

    // 2. Mach-O executable binary
    const binaryPath = path.join(tmpApp, "Contents/MacOS/DataClinic");
    assert.ok(fs.existsSync(binaryPath), "Mach-O binary must exist");
    const binStat = fs.statSync(binaryPath);
    assert.ok((binStat.mode & 0o111) !== 0, "Mach-O binary must have executable permission");
    const fileRes = spawnSync("file", [binaryPath], { encoding: "utf8" });
    assert.equal(fileRes.status, 0);
    assert.match(fileRes.stdout, /Mach-O 64-bit executable/);

    // 3. AppIcon.icns magic header & non-trivial size
    const icnsPath = path.join(tmpApp, "Contents/Resources/AppIcon.icns");
    assert.ok(fs.existsSync(icnsPath), "AppIcon.icns must exist");
    const icnsBytes = fs.readFileSync(icnsPath);
    assert.ok(icnsBytes.length > 10_000, `AppIcon.icns unexpectedly small (${icnsBytes.length} bytes)`);
    assert.equal(icnsBytes.subarray(0, 4).toString("ascii"), "icns");

    // 4. Ad-hoc code signature verification
    const verifySig = spawnSync("codesign", ["--verify", "--deep", "--strict", tmpApp], { encoding: "utf8" });
    assert.equal(
      verifySig.status,
      0,
      `codesign verification failed:\n${verifySig.stdout}\n${verifySig.stderr}`,
    );
  });

  it("installs and cleanly replaces DataClinic Next.app through the default npm command", {
    skip: process.platform !== "darwin",
  }, () => {
    const tmpApp = path.join(TEST_ROOT, "install-src", "DataClinic Next.app");
    const appsDir = path.join(TEST_ROOT, "apps-dir");
    const staleResourceDir = path.join(appsDir, "DataClinic Next.app", "Contents", "Resources");
    fs.mkdirSync(staleResourceDir, { recursive: true });
    const staleFile = path.join(staleResourceDir, "stale.txt");
    fs.writeFileSync(staleFile, "stale", "utf8");

    const build = spawnSync(
      "npm",
      ["run", "desktop:build", "--", "--out", tmpApp, "--install-dir", appsDir],
      { cwd: REPO_ROOT, encoding: "utf8", timeout: 120_000 },
    );

    assert.equal(
      build.status,
      0,
      `npm run desktop:build -- --install-dir failed (status=${build.status}):\nSTDOUT:\n${build.stdout}\nSTDERR:\n${build.stderr}`,
    );
    assert.match(build.stdout, /Installed macOS desktop bundle:/);

    const installedApp = path.join(appsDir, "DataClinic Next.app");
    assert.equal(fs.existsSync(path.join(installedApp, "Contents", "Resources", "stale.txt")), false);
    const infoPlist = path.join(installedApp, "Contents", "Info.plist");
    const info = spawnSync("plutil", ["-convert", "json", "-o", "-", infoPlist], { encoding: "utf8" });
    assert.equal(info.status, 0, info.stderr);
    const plist = JSON.parse(info.stdout) as Record<string, string>;
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as { version: string };
    assert.equal(plist.CFBundleIdentifier, "io.dataclinic.studio.next");
    assert.equal(plist.CFBundleExecutable, "DataClinicNext");
    assert.equal(plist.CFBundleShortVersionString, pkg.version);
    assert.equal(plist.DataClinicStudioNextRoot, path.join(REPO_ROOT, "studio-next"));
    assert.ok(fs.existsSync(path.join(installedApp, "Contents", "MacOS", "DataClinicNext")));
    assert.ok(fs.existsSync(path.join(installedApp, "Contents", "Resources", "AppIcon.icns")));

    const verifySig = spawnSync("codesign", ["--verify", "--deep", "--strict", installedApp], { encoding: "utf8" });
    assert.equal(
      verifySig.status,
      0,
      `Installed bundle codesign verification failed:\n${verifySig.stdout}\n${verifySig.stderr}`,
    );
  });
});
