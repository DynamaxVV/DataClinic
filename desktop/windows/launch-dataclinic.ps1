[CmdletBinding()]
param()

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$ListeningRegex = 'DataClinic Studio Next listening on (http://127\.0\.0\.1:\d+)'

function Test-ValidRepoRoot {
    param([string]$Candidate)
    if ([string]::IsNullOrWhiteSpace($Candidate)) { return $false }
    $pkgPath = Join-Path $Candidate "package.json"
    $cliPath = Join-Path $Candidate "src\cli.ts"
    $nextEntryPath = Join-Path $Candidate "studio-next\server\index.ts"
    if (-not (Test-Path -LiteralPath $pkgPath -PathType Leaf)) { return $false }
    if (-not (Test-Path -LiteralPath $cliPath -PathType Leaf)) { return $false }
    if (-not (Test-Path -LiteralPath $nextEntryPath -PathType Leaf)) { return $false }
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
    throw "Unable to locate a valid DataClinic repository root (expected package.json, src\cli.ts, and studio-next\server\index.ts)."
}

function Format-WindowsArgument {
    param([Parameter(Mandatory = $true)][string]$Value)
    if ($Value.Length -gt 0 -and $Value -notmatch '[\s"]') {
        return $Value
    }
    $escaped = [System.Text.RegularExpressions.Regex]::Replace($Value, '(\\*)"', '$1$1\"')
    $escaped = [System.Text.RegularExpressions.Regex]::Replace($escaped, '(\\+)$', '$1$1')
    return '"' + $escaped + '"'
}

function Resolve-NodeBinary {
    if ($env:DATACLINIC_NODE_BIN -and (Test-Path -LiteralPath $env:DATACLINIC_NODE_BIN -PathType Leaf)) {
        return $env:DATACLINIC_NODE_BIN
    }
    $cmd = Get-Command node -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source -and (Test-Path -LiteralPath $cmd.Source -PathType Leaf)) {
        return $cmd.Source
    }
    $candidates = @()
    if ($env:ProgramFiles) {
        $candidates += (Join-Path $env:ProgramFiles "nodejs\node.exe")
    }
    if (${env:ProgramFiles(x86)}) {
        $candidates += (Join-Path ${env:ProgramFiles(x86)} "nodejs\node.exe")
    }
    if ($env:LOCALAPPDATA) {
        $candidates += (Join-Path $env:LOCALAPPDATA "Programs\nodejs\node.exe")
    }
    if ($env:NVM_SYMLINK) {
        $candidates += (Join-Path $env:NVM_SYMLINK "node.exe")
    }
    foreach ($candidate in $candidates) {
        if ($candidate -and (Test-Path -LiteralPath $candidate -PathType Leaf)) {
            return $candidate
        }
    }
    throw "Node.js binary not found. Install Node.js 22.5+ or set DATACLINIC_NODE_BIN."
}

function Resolve-AppBrowser {
    $candidates = @()
    if (${env:ProgramFiles(x86)}) {
        $candidates += (Join-Path ${env:ProgramFiles(x86)} "Microsoft\Edge\Application\msedge.exe")
    }
    if ($env:ProgramFiles) {
        $candidates += (Join-Path $env:ProgramFiles "Microsoft\Edge\Application\msedge.exe")
    }
    if ($env:LOCALAPPDATA) {
        $candidates += (Join-Path $env:LOCALAPPDATA "Microsoft\Edge\Application\msedge.exe")
    }
    if ($env:ProgramFiles) {
        $candidates += (Join-Path $env:ProgramFiles "Google\Chrome\Application\chrome.exe")
    }
    if (${env:ProgramFiles(x86)}) {
        $candidates += (Join-Path ${env:ProgramFiles(x86)} "Google\Chrome\Application\chrome.exe")
    }
    if ($env:LOCALAPPDATA) {
        $candidates += (Join-Path $env:LOCALAPPDATA "Google\Chrome\Application\chrome.exe")
    }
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
    param(
        [System.Diagnostics.Process]$Process,
        [Nullable[int]]$ProcessId = $null,
        [switch]$Dispose
    )
    $targetPid = $ProcessId
    if ($null -ne $Process -and $null -eq $targetPid) {
        try {
            $targetPid = $Process.Id
        } catch {
            # Process handle may already be disposed.
        }
    }

    try {
        if ($null -ne $Process -and -not $Process.HasExited) {
            if ($null -ne $targetPid) {
                & taskkill.exe /PID $targetPid /T 2>$null | Out-Null
                if (-not $Process.WaitForExit(1500)) {
                    & taskkill.exe /PID $targetPid /T /F 2>$null | Out-Null
                    [void]$Process.WaitForExit(2000)
                } else {
                    # Sweep any non-GUI descendant (e.g. tsx/esbuild) that ignored graceful /T.
                    & taskkill.exe /PID $targetPid /T /F 2>$null | Out-Null
                }
            }
            if (-not $Process.HasExited) {
                $Process.Kill()
                [void]$Process.WaitForExit(2000)
            }
        } elseif ($null -ne $targetPid) {
            # Sweep any surviving descendant processes while the parent handle prevents PID reuse.
            & taskkill.exe /PID $targetPid /T /F 2>$null | Out-Null
        }
    } catch {
        if ($null -ne $targetPid) {
            try {
                & taskkill.exe /PID $targetPid /T /F 2>$null | Out-Null
            } catch {
                # Ignore if taskkill failed or process tree already exited.
            }
        }
        if ($null -ne $Process) {
            try {
                if (-not $Process.HasExited) {
                    $Process.Kill()
                }
            } catch {
                # Ignore if process already exited.
            }
        }
    } finally {
        if ($Dispose -and $null -ne $Process) {
            try {
                $Process.Dispose()
            } catch {
                # Ignore disposal errors.
            }
        }
    }
}

$repoRoot = Resolve-RepoRoot
if (-not (Test-Path -LiteralPath (Join-Path $repoRoot "node_modules") -PathType Container)) {
    throw "Missing node_modules in '$repoRoot'. Run 'npm install' first."
}

$nodeBin = Resolve-NodeBinary
$studioProc = $null
$studioPid = $null
$browserProc = $null
$profileDir = $null
$cleanupState = [hashtable]::Synchronized(@{ StudioPid = $null })
$exitEventSub = $null

try {
    $exitEventSub = Register-EngineEvent -SourceIdentifier PowerShell.Exiting -MessageData $cleanupState -Action {
        $state = $Event.MessageData
        if ($state -and $state.StudioPid) {
            try {
                & taskkill.exe /PID $state.StudioPid /T /F 2>$null | Out-Null
            } catch {
                # Best-effort process-tree cleanup during host exit.
            }
        }
    }

    Write-Host "Starting DataClinic Studio Next..."

    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $nodeBin
    $psi.Arguments = "--no-warnings --import tsx/esm studio-next/server/index.ts --port 0 --host 127.0.0.1"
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
    $studioPid = $studioProc.Id
    $cleanupState.StudioPid = $studioPid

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
        $timedOut = -not $studioProc.HasExited
        Stop-StudioProcessTree -Process $studioProc -ProcessId $studioPid
        $stderrText = ""
        try {
            if ($stderrTask.Wait(1000)) {
                $stderrText = $stderrTask.Result
            }
        } catch {
            # Ignore pipe drain failure after forced termination.
        }
        $details = @($stdoutLines) -join [Environment]::NewLine
        $headline = if ($timedOut) {
            "DataClinic Studio failed to start within 30s."
        } else {
            "DataClinic Studio exited before becoming ready."
        }
        throw ($headline + [Environment]::NewLine + $details + [Environment]::NewLine + $stderrText)
    }

    # Keep draining stdout in the background so the pipe never blocks.
    $null = $studioProc.StandardOutput.ReadToEndAsync()
    Write-Host "DataClinic Studio ready at $studioUrl"

    $browserExe = Resolve-AppBrowser
    if ($browserExe) {
        $profileDir = Join-Path ([System.IO.Path]::GetTempPath()) ("dataclinic-app-" + [Guid]::NewGuid().ToString("N"))
        [void][System.IO.Directory]::CreateDirectory($profileDir)

        $rawBrowserArgs = @(
            "--app=$studioUrl",
            "--user-data-dir=$profileDir",
            "--no-first-run",
            "--no-default-browser-check",
            "--window-size=1360,880"
        )
        $browserArgs = ($rawBrowserArgs | ForEach-Object { Format-WindowsArgument $_ }) -join " "

        $browserProc = Start-Process -FilePath $browserExe -ArgumentList $browserArgs -PassThru -ErrorAction Stop
        if ($null -eq $browserProc) {
            throw "Failed to launch browser window ('$browserExe')."
        }
        Write-Host "Workbench window opened. Close the window to stop DataClinic cleanly."
        # Poll with a short timeout so Ctrl+C interrupts promptly and triggers finally cleanup.
        while (-not $browserProc.WaitForExit(250)) {
            if ($studioProc.HasExited) {
                Write-Warning "DataClinic Studio backend exited unexpectedly."
                break
            }
        }
    } else {
        Write-Host "Edge/Chrome not found; opening default browser."
        Start-Process -FilePath $studioUrl -ErrorAction Stop
        Read-Host "Press Enter here to stop DataClinic Studio"
    }
} finally {
    Stop-StudioProcessTree -Process $studioProc -ProcessId $studioPid -Dispose
    $cleanupState.StudioPid = $null
    if ($null -ne $exitEventSub) {
        Unregister-Event -SubscriptionId $exitEventSub.Id -ErrorAction SilentlyContinue
    }
    if ($null -ne $browserProc) {
        try {
            $browserProc.Dispose()
        } catch {
            # Ignore disposal errors.
        }
    }
    if ($profileDir -and (Test-Path -LiteralPath $profileDir)) {
        Remove-Item -LiteralPath $profileDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}
