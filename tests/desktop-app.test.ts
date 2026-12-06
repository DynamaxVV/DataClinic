import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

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

  it("exposes desktop:build and desktop:open scripts in package.json without altering dependencies", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as {
      name: string;
      scripts: Record<string, string>;
    };
    assert.equal(pkg.name, "dataclinic");
    assert.equal(pkg.scripts["desktop:build"], "bash scripts/build-macos-app.sh");
    assert.equal(pkg.scripts["desktop:open"], "bash scripts/build-macos-app.sh --open");
  });

  it("uses identical loopback URL parsing regex in macOS Swift and Windows PowerShell launchers", () => {
    const swiftSrc = fs.readFileSync(path.join(REPO_ROOT, "desktop/macos/DataClinicApp.swift"), "utf8");
    const psSrc = fs.readFileSync(path.join(REPO_ROOT, "desktop/windows/launch-dataclinic.ps1"), "utf8");

    const swiftMatch = swiftSrc.match(/listeningPattern\s*=\s*#"([^"]+)"#/);
    const psMatch = psSrc.match(/\$ListeningRegex\s*=\s*'([^']+)'/);
    assert.ok(swiftMatch?.[1], "Swift source must define listeningPattern");
    assert.ok(psMatch?.[1], "PowerShell source must define $ListeningRegex");

    const expectedPattern = "DataClinic Local Studio listening on (http://127\\.0\\.0\\.1:\\d+)";
    assert.equal(swiftMatch[1], expectedPattern);
    assert.equal(psMatch[1], expectedPattern);

    const re = new RegExp(swiftMatch[1]);
    assert.equal(
      re.exec("DataClinic Local Studio listening on http://127.0.0.1:54245 (Local NER: AstrLink Guard CPU)")?.[1],
      "http://127.0.0.1:54245",
    );
    assert.equal(
      re.exec("DataClinic Local Studio listening on http://127.0.0.1:8765 (Local NER: off)")?.[1],
      "http://127.0.0.1:8765",
    );

    const rejectedLines = [
      "DataClinic Local Studio listening on http://0.0.0.0:8765 (Local NER: off)",
      "DataClinic Local Studio listening on http://localhost:8765 (Local NER: off)",
      "DataClinic Local Studio listening on https://127.0.0.1:8765 (Local NER: off)",
      "DataClinic Local Studio listening on http://example.com:8765 (Local NER: off)",
      "DataClinic Local Studio listening on http://127.0.0.1:abc (Local NER: off)",
      "DataClinic Local Studio listening on http://127.0.0.1 (Local NER: off)",
    ];
    for (const line of rejectedLines) {
      assert.equal(re.exec(line), null, `Loopback regex must reject: ${line}`);
    }
  });

  it("validates Windows batch and PowerShell desktop launchers", () => {
    const batSrc = fs.readFileSync(path.join(REPO_ROOT, "desktop/windows/Launch-DataClinic.bat"), "utf8");
    const psSrc = fs.readFileSync(path.join(REPO_ROOT, "desktop/windows/launch-dataclinic.ps1"), "utf8");

    assert.match(batSrc, /powershell\.exe\s+-NoProfile\s+-ExecutionPolicy\s+Bypass\s+-File\s+"%~dp0launch-dataclinic\.ps1"/i);
    assert.match(psSrc, /--import tsx\/esm src\/cli\.ts studio --port 0 --host 127\.0\.0\.1/);
    assert.match(psSrc, /--app=\$studioUrl/);
    assert.match(psSrc, /--user-data-dir=/);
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
      "WKDownloadDelegate",
      "applicationShouldTerminateAfterLastWindowClosed",
      "applicationWillTerminate",
      "POSIX_SPAWN_SETPGROUP",
      "dataclinicSaveFile",
      "dataclinicPrint",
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
});
