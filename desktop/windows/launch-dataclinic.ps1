[CmdletBinding()]
param()

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$ListeningRegex = 'DataClinic Local Studio listening on (http://127\.0\.0\.1:\d+)'

function Test-ValidRepoRoot {
    param([string]$Candidate)
    if ([string]::IsNullOrWhiteSpace($Candidate)) { return $false }
    $pkgPath = Join-Path $Candidate "package.json"
    $cliPath = Join-Path $Candidate "src\cli.ts"
    if (-not (Test-Path -LiteralPath $pkgPath -PathType Leaf)) { return $false }
    if (-not (Test-Path -LiteralPath $cliPath -PathType Leaf)) { return $false }
    try {
        $pkg = Get-Content -LiteralPath $pkgPath -Raw -Encoding UTF8 | ConvertFrom-Json
        return ($pkg.name -eq "dataclinic")
    } catch {
        return $false
    }
}

function Resolve-RepoRoot {
    if ($env:DATACLINIC_ROOT -and (Test-ValidRepoRoot $env:DATACLINIC_ROOT)) {
        return (Resolve-Path -LiteralPath $env:DATACLINIC_ROOT).Path
    }
    $relativeRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot "..\..")).Path
    if (Test-ValidRepoRoot $relativeRoot) {
        return $relativeRoot
    }
    throw "Unable to locate a valid DataClinic repository root (expected package.json and src\cli.ts)."
}

function Resolve-NodeBinary {
    if ($env:DATACLINIC_NODE_BIN -and (Test-Path -LiteralPath $env:DATACLINIC_NODE_BIN -PathType Leaf)) {
        return $env:DATACLINIC_NODE_BIN
    }
    $cmd = Get-Command node -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source -and (Test-Path -LiteralPath $cmd.Source -PathType Leaf)) {
        return $cmd.Source
    }
    $candidates = @(
        (Join-Path $env:ProgramFiles "nodejs\node.exe"),
        (Join-Path ${env:ProgramFiles(x86)} "nodejs\node.exe"),
        (Join-Path $env:LOCALAPPDATA "Programs\nodejs\node.exe")
    )
    if ($env:NVM_SYMLINK) {
        $candidates += (Join-Path $env:NVM_SYMLINK "node.exe")
    }
    foreach ($candidate in $candidates) {
        if ($candidate -and (Test-Path -LiteralPath $candidate -PathType Leaf)) {
            return $candidate
        }
    }
    throw "Node.js binary not found. Install Node.js 20+ or set DATACLINIC_NODE_BIN."
}

function Resolve-AppBrowser {
    $candidates = @(
        (Join-Path ${env:ProgramFiles(x86)} "Microsoft\Edge\Application\msedge.exe"),
        (Join-Path $env:ProgramFiles "Microsoft\Edge\Application\msedge.exe"),
        (Join-Path $env:LOCALAPPDATA "Microsoft\Edge\Application\msedge.exe"),
        (Join-Path $env:ProgramFiles "Google\Chrome\Application\chrome.exe"),
        (Join-Path ${env:ProgramFiles(x86)} "Google\Chrome\Application\chrome.exe"),
        (Join-Path $env:LOCALAPPDATA "Google\Chrome\Application\chrome.exe")
    )
    foreach ($candidate in $candidates) {
        if ($candidate -and (Test-Path -LiteralPath $candidate -PathType Leaf)) {
            return $candidate
        }
    }
    foreach ($name in @("msedge.exe", "chrome.exe")) {
        $found = Get-Command $name -ErrorAction SilentlyContinue
        if ($found -and $found.Source -and (Test-Path -LiteralPath $found.Source -PathType Leaf)) {
            return $found.Source
        }
    }
    return $null
}

function Stop-StudioProcessTree {
    param([System.Diagnostics.Process]$Process)
    if ($null -eq $Process) { return }
    try {
        if (-not $Process.HasExited) {
            $procId = $Process.Id
            & taskkill.exe /PID $procId /T 2>$null | Out-Null
            if (-not $Process.WaitForExit(1500)) {
                & taskkill.exe /PID $procId /T /F 2>$null | Out-Null
                [void]$Process.WaitForExit(2000)
            }
        }
    } catch {
        try {
            if (-not $Process.HasExited) {
                $Process.Kill()
            }
        } catch {
            # Ignore if process already exited.
        }
    } finally {
        $Process.Dispose()
    }
}

$repoRoot = Resolve-RepoRoot
if (-not (Test-Path -LiteralPath (Join-Path $repoRoot "node_modules") -PathType Container)) {
    throw "Missing node_modules in '$repoRoot'. Run 'npm install' first."
}

$nodeBin = Resolve-NodeBinary
$studioProc = $null
$profileDir = $null

try {
    Write-Host "Starting DataClinic Local Studio..."

    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $nodeBin
    $psi.Arguments = "--no-warnings --import tsx/esm src/cli.ts studio --port 0 --host 127.0.0.1"
    $psi.WorkingDirectory = $repoRoot
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true
    $psi.EnvironmentVariables["NO_COLOR"] = "1"

    $studioProc = New-Object System.Diagnostics.Process
    $studioProc.StartInfo = $psi
    if (-not $studioProc.Start()) {
        throw "Failed to spawn DataClinic Studio process."
    }

    $stderrTask = $studioProc.StandardError.ReadToEndAsync()
    $stdoutLines = New-Object System.Collections.Generic.List[string]
    $studioUrl = $null
    $deadline = [DateTime]::UtcNow.AddSeconds(30)
    $lineTask = $studioProc.StandardOutput.ReadLineAsync()

    while ([DateTime]::UtcNow -lt $deadline) {
        if ($lineTask.Wait(200)) {
            $line = $lineTask.Result
            if ($null -eq $line) {
                break
            }
            $stdoutLines.Add($line)
            if ($line -match $ListeningRegex) {
                $candidateUrl = $Matches[1]
                $uri = $null
                if ([Uri]::TryCreate($candidateUrl, [UriKind]::Absolute, [ref]$uri) -and
                    $uri.Scheme -eq "http" -and
                    $uri.Host -eq "127.0.0.1" -and
                    $uri.Port -ge 1 -and
                    $uri.Port -le 65535) {
                    $studioUrl = $candidateUrl
                    break
                }
            }
            $lineTask = $studioProc.StandardOutput.ReadLineAsync()
        } elseif ($studioProc.HasExited) {
            break
        }
    }

    if (-not $studioUrl) {
        $stderrText = ""
        if ($stderrTask.Wait(1000)) {
            $stderrText = $stderrTask.Result
        }
        $details = @($stdoutLines) -join [Environment]::NewLine
        throw ("DataClinic Studio failed to start within 30s." + [Environment]::NewLine + $details + [Environment]::NewLine + $stderrText)
    }

    # Keep draining stdout in the background so the pipe never blocks.
    $null = $studioProc.StandardOutput.ReadToEndAsync()
    Write-Host "DataClinic Studio ready at $studioUrl"

    $browserExe = Resolve-AppBrowser
    if ($browserExe) {
        $profileDir = Join-Path ([System.IO.Path]::GetTempPath()) ("dataclinic-app-" + [Guid]::NewGuid().ToString("N"))
        New-Item -ItemType Directory -Path $profileDir -Force | Out-Null

        $browserArgs = @(
            "--app=$studioUrl",
            "--user-data-dir=`"$profileDir`"",
            "--no-first-run",
            "--no-default-browser-check",
            "--window-size=1360,880"
        ) -join " "

        $browserProc = Start-Process -FilePath $browserExe -ArgumentList $browserArgs -PassThru
        Write-Host "Workbench window opened. Close the window to stop DataClinic cleanly."
        $browserProc.WaitForExit()
    } else {
        Write-Host "Edge/Chrome not found; opening default browser."
        Start-Process $studioUrl
        Read-Host "Press Enter here to stop DataClinic Studio"
    }
} finally {
    Stop-StudioProcessTree -Process $studioProc
    if ($profileDir -and (Test-Path -LiteralPath $profileDir)) {
        Remove-Item -LiteralPath $profileDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}
