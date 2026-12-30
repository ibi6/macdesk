<#
.SYNOPSIS
Runs MacDesk verification checks and writes evidence logs.

.DESCRIPTION
Phase 3 wrapper for the Prove bot. It never uses the daily MacDesk config
directory, never runs --test-desktop, never runs live network tests, and never
installs an update. All UI runs use a fresh --test-data-dir under the evidence
folder. The isolated profile is gated by -ConfirmIsolated and must only run on
a dedicated Windows test desktop.

.PARAMETER Profile
quick    : cargo test --workspace --locked
standard : all-targets tests + doc tests + release build
ui       : isolated smoke + one panel check
bench    : isolated Dock benchmark
isolated : ignored tests that open real windows (dedicated Windows desktop only)
all      : standard + ui + bench

.PARAMETER ConfirmIsolated
Required for -Profile isolated. Confirms this is a dedicated Windows test
desktop, not the daily session.

.PARAMETER Exe
Path to macdesk.exe. Defaults to target\release\macdesk.exe, then
target\debug\macdesk.exe.

.PARAMETER OutputDir
Evidence directory. Defaults to %TEMP%\macdesk-verify-<timestamp>.

.PARAMETER Panel
updates | shortcuts | launchpad | todo | countdown. Used by -Profile ui.

.PARAMETER WithClippy
Also run clippy in the standard profile. Historical warnings are recorded but
do not fail this script in Phase 1.

.EXAMPLE
powershell -ExecutionPolicy Bypass -File tools\verify-macdesk.ps1 -Profile quick
powershell -ExecutionPolicy Bypass -File tools\verify-macdesk.ps1 -Profile ui -Panel updates
powershell -ExecutionPolicy Bypass -File tools\verify-macdesk.ps1 -Profile bench
powershell -ExecutionPolicy Bypass -File tools\verify-macdesk.ps1 -Profile isolated -ConfirmIsolated
#>
[CmdletBinding()]
param(
    [ValidateSet('quick', 'standard', 'ui', 'bench', 'isolated', 'all')]
    [string]$Profile = 'quick',

    [switch]$ConfirmIsolated,

    [string]$Exe = '',

    [string]$OutputDir = '',

    [ValidateSet('updates', 'shortcuts', 'launchpad', 'todo', 'countdown')]
    [string]$Panel = 'updates',

    [int]$SmokeSeconds = 8,

    [int]$BenchSeconds = 14,

    [int]$PanelSeconds = 15,

    [switch]$WithClippy
)

$ErrorActionPreference = 'Stop'
$script:RepoRoot = Split-Path -Parent $PSScriptRoot
$script:Failures = @()
$script:Checks = @()

function Resolve-EvidenceDir {
    param([string]$Path)

    if ([string]::IsNullOrWhiteSpace($Path)) {
        $Path = Join-Path $env:TEMP ("macdesk-verify-" + (Get-Date -Format 'yyyyMMdd-HHmmss'))
    }
    New-Item -ItemType Directory -Force -Path $Path | Out-Null
    return (Resolve-Path -LiteralPath $Path).Path
}

function Write-Section {
    param([string]$Text)
    Write-Host ''
    Write-Host ("=== " + $Text + " ===") -ForegroundColor Cyan
}

function Quote-NativeArg {
    param([string]$Arg)
    if ($Arg -match '[\s"]') {
        return '"' + ($Arg -replace '"', '\"') + '"'
    }
    return $Arg
}

function Invoke-Check {
    param(
        [string]$Name,
        [string]$FilePath,
        [string[]]$Arguments,
        [string]$ExpectText = '',
        [string]$LogFile = '',
        [switch]$GuiProcess,
        [switch]$Informational
    )

    $logPath = Join-Path $script:EvidenceDir ($Name + '.log')
    Write-Host ("[verify] " + $Name + ": " + $FilePath + " " + ($Arguments -join ' ')) -ForegroundColor DarkGray

    $previousEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        if ($GuiProcess) {
            # Windows GUI executables return immediately when invoked with & in
            # Windows PowerShell 5.1. Start-Process -Wait is required to get the
            # real exit code and to keep the evidence log attached to the run.
            $stdoutPath = Join-Path $script:EvidenceDir ($Name + '.stdout.log')
            $stderrPath = Join-Path $script:EvidenceDir ($Name + '.stderr.log')
            $argLine = ($Arguments | ForEach-Object { Quote-NativeArg $_ }) -join ' '
            $proc = Start-Process -FilePath $FilePath -ArgumentList $argLine -Wait -PassThru -NoNewWindow -RedirectStandardOutput $stdoutPath -RedirectStandardError $stderrPath
            $code = $proc.ExitCode
            $output = @()
            if (Test-Path -LiteralPath $stdoutPath) {
                $output += Get-Content -LiteralPath $stdoutPath -Raw
            }
            if (Test-Path -LiteralPath $stderrPath) {
                $output += Get-Content -LiteralPath $stderrPath -Raw
            }
        }
        else {
            $output = & $FilePath @Arguments 2>&1
            $code = $LASTEXITCODE
        }
    }
    finally {
        $ErrorActionPreference = $previousEap
    }

    if ($null -eq $code) {
        $code = 1
    }

    if (-not [string]::IsNullOrWhiteSpace($LogFile) -and (Test-Path -LiteralPath $LogFile)) {
        $output += Get-Content -LiteralPath $LogFile -Raw
    }

    $text = ($output | Out-String)
    $text | Set-Content -LiteralPath $logPath -Encoding UTF8
    Write-Host $text

    if (-not [string]::IsNullOrWhiteSpace($ExpectText)) {
        if ($text -notmatch [regex]::Escape($ExpectText)) {
            Write-Warning ("Expected text not found in output: " + $ExpectText)
        }
    }

    $script:Checks += [pscustomobject]@{
        Name = $Name
        ExitCode = [int]$code
        Log = $logPath
        Informational = [bool]$Informational
    }

    if ($code -ne 0) {
        if ($Informational) {
            Write-Warning ("Informational check failed (not counted): " + $Name + " (exit " + $code + ")")
        }
        else {
            $script:Failures += ($Name + " (exit " + $code + ")")
        }
    }

    return [int]$code
}

function Resolve-MacDeskExe {
    if (-not [string]::IsNullOrWhiteSpace($Exe)) {
        if (-not (Test-Path -LiteralPath $Exe)) {
            throw ("macdesk.exe not found: " + $Exe)
        }
        return (Resolve-Path -LiteralPath $Exe).Path
    }

    $candidates = @(
        (Join-Path $script:RepoRoot 'target\release\macdesk.exe'),
        (Join-Path $script:RepoRoot 'target\debug\macdesk.exe')
    )
    foreach ($candidate in $candidates) {
        if (Test-Path -LiteralPath $candidate) {
            return (Resolve-Path -LiteralPath $candidate).Path
        }
    }

    throw 'macdesk.exe not found. Build first with: cargo build --workspace --release --locked --offline (or pass -Exe).'
}

function New-IsolatedTestDir {
    param([string]$Name)

    $dir = Join-Path $script:EvidenceDir ("test-data-" + $Name)
    if (Test-Path -LiteralPath $dir) {
        Remove-Item -LiteralPath $dir -Recurse -Force
    }
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
    return $dir
}

function Assert-Cargo {
    $cargo = Get-Command cargo -ErrorAction SilentlyContinue
    if ($null -eq $cargo) {
        throw 'cargo was not found in PATH.'
    }
}

function Invoke-Quick {
    Write-Section 'quick: cargo test'
    Assert-Cargo
    Invoke-Check -Name 'cargo-test-workspace' -FilePath 'cargo' -Arguments @('test', '--workspace', '--locked')
}

function Invoke-Standard {
    Write-Section 'standard: all-targets tests + doc tests + release build'
    Assert-Cargo
    Invoke-Check -Name 'cargo-test-all-targets' -FilePath 'cargo' -Arguments @('test', '--workspace', '--all-targets', '--locked', '--offline')
    Invoke-Check -Name 'cargo-test-doc' -FilePath 'cargo' -Arguments @('test', '--workspace', '--doc', '--locked', '--offline')
    Invoke-Check -Name 'cargo-build-release' -FilePath 'cargo' -Arguments @('build', '--workspace', '--release', '--locked', '--offline')
    if ($WithClippy) {
        Invoke-Check -Name 'cargo-clippy' -FilePath 'cargo' -Arguments @('clippy', '--workspace', '--all-targets', '--locked', '--offline') -Informational
    }
}

function Invoke-Ui {
    Write-Section 'ui: isolated smoke + panel check'
    $exePath = Resolve-MacDeskExe

    $smokeDir = New-IsolatedTestDir 'ui-smoke'
    Invoke-Check -Name 'ui-smoke' -FilePath $exePath -Arguments @('--smoke-test', [string]$SmokeSeconds, '--test-data-dir', $smokeDir) -ExpectText 'SMOKE_OK' -GuiProcess -LogFile (Join-Path $smokeDir 'logs\macdesk-rs.log')

    $panelDir = New-IsolatedTestDir ('ui-panel-' + $Panel)
    $panelArgs = @()
    if ($Panel -eq 'updates' -or $Panel -eq 'shortcuts') {
        $panelArgs += '--settings'
    }
    else {
        $panelArgs += '--test-shell'
    }
    $panelArgs += @('--smoke-test', [string]$PanelSeconds, '--test-data-dir', $panelDir)

    $previousPanel = $env:MACDESK_QA_PANEL
    try {
        $env:MACDESK_QA_PANEL = $Panel
        Invoke-Check -Name ('ui-panel-' + $Panel) -FilePath $exePath -Arguments $panelArgs -ExpectText 'SMOKE_OK' -GuiProcess -LogFile (Join-Path $panelDir 'logs\macdesk-rs.log')
    }
    finally {
        if ($null -eq $previousPanel) {
            Remove-Item Env:MACDESK_QA_PANEL -ErrorAction SilentlyContinue
        }
        else {
            $env:MACDESK_QA_PANEL = $previousPanel
        }
    }
}

function Invoke-Bench {
    Write-Section 'bench: isolated Dock benchmark'
    $exePath = Resolve-MacDeskExe
    $benchDir = New-IsolatedTestDir 'bench-dock'
    Invoke-Check -Name 'bench-dock' -FilePath $exePath -Arguments @('--bench-dock', '--smoke-test', [string]$BenchSeconds, '--test-data-dir', $benchDir) -ExpectText 'BENCH_DOCK_OK' -GuiProcess -LogFile (Join-Path $benchDir 'logs\macdesk-rs.log')
}

function Invoke-Isolated {
    Write-Section 'isolated: real-window tests on a dedicated Windows desktop'
    if (-not $ConfirmIsolated) {
        throw 'Refusing -Profile isolated without -ConfirmIsolated. Run this only on a dedicated Windows test desktop, never on the daily session.'
    }
    $runner = Join-Path $script:RepoRoot 'tools\run-ignored-tests.ps1'
    if (-not (Test-Path -LiteralPath $runner)) {
        throw ('Missing ignored-tests runner: ' + $runner)
    }
    Invoke-Check -Name 'isolated-desktop' -FilePath 'powershell.exe' -Arguments @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $runner, '-Group', 'isolated-desktop')
}

function Write-Summary {
    $summaryPath = Join-Path $script:EvidenceDir 'summary.txt'
    $lines = @()
    $lines += ("profile: " + $Profile)
    $lines += ("exe: " + $Exe)
    $lines += ("started: " + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'))
    $lines += ''
    foreach ($check in $script:Checks) {
        $suffix = ''
        if ($check.Informational) {
            $suffix = ' [informational]'
        }
        $lines += ("{0}: exit {1}{2} -> {3}" -f $check.Name, $check.ExitCode, $suffix, $check.Log)
    }
    $lines += ''
    if ($script:Failures.Count -eq 0) {
        $lines += 'RESULT: PASS'
    }
    else {
        $lines += 'RESULT: FAIL'
        foreach ($failure in $script:Failures) {
            $lines += ("  - " + $failure)
        }
    }
    $lines | Set-Content -LiteralPath $summaryPath -Encoding UTF8
    Write-Host ''
    Write-Host ("Evidence: " + $script:EvidenceDir) -ForegroundColor Cyan
    Write-Host ("Summary:  " + $summaryPath) -ForegroundColor Cyan
    foreach ($line in $lines) {
        Write-Host $line
    }
}

$script:EvidenceDir = Resolve-EvidenceDir -Path $OutputDir
Write-Host ("[verify] repository: " + $script:RepoRoot) -ForegroundColor DarkGray
Write-Host ("[verify] evidence:   " + $script:EvidenceDir) -ForegroundColor DarkGray

switch ($Profile) {
    'quick' {
        Invoke-Quick
    }
    'standard' {
        Invoke-Standard
    }
    'ui' {
        Invoke-Ui
    }
    'bench' {
        Invoke-Bench
    }
    'isolated' {
        Invoke-Isolated
    }
    'all' {
        Invoke-Standard
        Invoke-Ui
        Invoke-Bench
    }
}

Write-Summary
if ($script:Failures.Count -gt 0) {
    exit 1
}
exit 0
