<#
.SYNOPSIS
Runs the #[ignore] tests of the macdesk workspace in named groups.

.DESCRIPTION
With no arguments the script only lists the groups, their test names and counts.
Pass -Group <name|all> to actually run cargo test --workspace --locked -- --ignored
with exact test-name filters. Pass -List to force the listing.
Works on Windows PowerShell 5.1 and PowerShell 7+.

.PARAMETER Group
network | isolated-desktop | dual-monitor | explorer | harness | all

.PARAMETER List
Only list the selected (or all) groups; never execute tests.

.EXAMPLE
powershell -ExecutionPolicy Bypass -File tools\run-ignored-tests.ps1
powershell -ExecutionPolicy Bypass -File tools\run-ignored-tests.ps1 -Group network
$env:HTTP_PROXY='http://127.0.0.1:7890'; $env:HTTPS_PROXY=$env:HTTP_PROXY; $env:MACDESK_LIVE_NETWORK='1'
powershell -ExecutionPolicy Bypass -File tools\run-ignored-tests.ps1 -Group network
#>
[CmdletBinding()]
param(
    [string]$Group = '',
    [switch]$List
)

$ErrorActionPreference = 'Stop'

$Groups = [ordered]@{
    'network' = [ordered]@{
        Summary = 'Live network tests: media lyrics fetches (4) + Wallhaven catalog (1).'
        ExtraArgs = @('--show-output')
        Hints = @(
            'Needs live internet access; HTTP_PROXY / HTTPS_PROXY are inherited by cargo and the test process when set.',
            'Wallhaven live_catalog only sends a real request when MACDESK_LIVE_NETWORK=1 (see BUGS.md #55); otherwise it prints a skip line and passes.'
        )
        Tests = @(
            'fetches_synced_lyrics_for_a_known_recording'
            'fetches_synced_lyrics_for_edge_recording_missing_in_lrclib'
            'fetches_synced_lyrics_for_netease_web_stasis_track'
            'fetches_synced_lyrics_for_a_browser_track_with_multiple_artists'
            'live_catalog_returns_sfw_high_resolution_items'
        )
    }
    'isolated-desktop' = [ordered]@{
        Summary = 'Tests that open real windows; run on an isolated Windows desktop only. Forced --test-threads=1.'
        ExtraArgs = @('--test-threads=1')
        Hints = @(
            'WARNING: these tests create real windows / register raw input; run them on an isolated desktop, not your daily session.',
            'Forced --test-threads=1 so the tests do not fight over the foreground window.'
        )
        Tests = @(
            'fullscreen_exit_restores_mouse_with_secondary_stage'
            'hover_sweep_and_gap_hits'
            'wechat_shell_flash_fixture'
            'island_live_render_sequence'
            'settings_rows_follow_parent_toggles_in_rendered_ui'
            'redesigned_control_center_pages_keep_controls_visible_and_actions_intact'
            'redesigned_pages_keep_navigation_and_controls_reachable'
            'reflow_controls'
            'isolated_appearance_editor'
            'multi_live_preview_lifecycle'
            'rapid_hover_restores_minimized_window_before_next_capture'
            'minimized_chrome_outside_the_cockpit_monitor_uses_hidden_live_frames'
            'reflow_lifecycle'
            'stage_preview_lifecycle'
            'minimized_focus_aspect_reads_restore_placement_not_parked_rect'
            'gallery_and_scaled_widget_frames'
            'redesigned_widget_actions_keep_original_todo_indices'
            'imported_widget_calendar_buttons_preserve_layout_and_preview_is_read_only'
            'widget_editors_keep_fields_and_save_actions_reachable'
            'imported_launchpad_keeps_animated_controls_and_selection_in_sync'
            'minimized_last_frames_end_to_end'
            'invalidate_re_measures_resized_source_geometry'
            'released_hero_thumbnail_rebinds_to_the_restored_source_size'
            'single_post_restore_sync_binds_restored_rcsource_without_retries'
            'maximized_reflow_and_user_takeover'
        )
    }
    'dual-monitor' = [ordered]@{
        Summary = 'Cross-display drag test; needs two displays.'
        ExtraArgs = @()
        Hints = @(
            'Needs two displays (two monitors attached).'
        )
        Tests = @(
            'cross_display_drag_end_releases_slot_instead_of_clamping'
        )
    }
    'explorer' = [ordered]@{
        Summary = 'Tray hook test against a real Explorer session.'
        ExtraArgs = @()
        Hints = @(
            'Needs a live Windows Explorer session (tray icons visible).'
        )
        Tests = @(
            'live_hook_enriches_items_from_real_explorer'
        )
    }
    'harness' = [ordered]@{
        Summary = 'Manual real-desktop harness (not a pass/fail unit test).'
        ExtraArgs = @()
        Hints = @(
            'Manual harness: needs HARNESS_EXPLORER_HWND, HARNESS_PEER_HWND and HARNESS_OUT_DIR (optional HARNESS_CYCLES, HARNESS_INTERVAL_MS).',
            'Run non-elevated alongside an already running user instance; pair with an external recorder.'
        )
        Tests = @(
            'real_desktop_focus_explorer_switch_harness'
        )
    }
}

function Show-GroupList {
    param([string[]]$Names)
    $total = 0
    foreach ($name in $Names) {
        $g = $Groups[$name]
        $total += $g.Tests.Count
        Write-Host ''
        Write-Host ("[{0}] ({1} tests)" -f $name, $g.Tests.Count) -ForegroundColor Cyan
        Write-Host ("  {0}" -f $g.Summary)
        foreach ($t in $g.Tests) {
            Write-Host ("    - {0}" -f $t)
        }
        foreach ($h in $g.Hints) {
            Write-Host ("  * {0}" -f $h) -ForegroundColor DarkGray
        }
    }
    Write-Host ''
    Write-Host ("Total: {0} groups, {1} ignored tests." -f $Names.Count, $total) -ForegroundColor Cyan
}

function Invoke-Group {
    param([string]$Name)
    $g = $Groups[$Name]

    Write-Host ''
    Write-Host ("=== group: {0} ({1} tests) ===" -f $Name, $g.Tests.Count) -ForegroundColor Cyan
    foreach ($h in $g.Hints) {
        Write-Host ("  * {0}" -f $h) -ForegroundColor Yellow
    }

    if ($Name -eq 'network') {
        $proxies = @()
        if ($env:HTTP_PROXY) { $proxies += ("HTTP_PROXY=" + $env:HTTP_PROXY) }
        if ($env:HTTPS_PROXY) { $proxies += ("HTTPS_PROXY=" + $env:HTTPS_PROXY) }
        if ($proxies.Count -gt 0) {
            Write-Host ("  proxy env detected and passed through: {0}" -f ($proxies -join ', ')) -ForegroundColor Yellow
        } else {
            Write-Host '  no HTTP_PROXY/HTTPS_PROXY in environment; direct connection will be used.' -ForegroundColor Yellow
        }
        if ($env:MACDESK_LIVE_NETWORK -eq '1') {
            Write-Host '  MACDESK_LIVE_NETWORK=1: Wallhaven test will send a live request.'
        } else {
            Write-Host '  MACDESK_LIVE_NETWORK is not "1": Wallhaven test will skip its live request. Set MACDESK_LIVE_NETWORK=1 to run it.' -ForegroundColor Yellow
        }
    }

    if ($Name -eq 'harness') {
        $harnessVars = @('HARNESS_EXPLORER_HWND', 'HARNESS_PEER_HWND', 'HARNESS_OUT_DIR', 'HARNESS_CYCLES', 'HARNESS_INTERVAL_MS')
        $present = @()
        foreach ($v in $harnessVars) {
            $val = [Environment]::GetEnvironmentVariable($v)
            if ($val) { $present += ("{0}={1}" -f $v, $val) }
        }
        if ($present.Count -gt 0) {
            Write-Host ("  HARNESS_* env detected: {0}" -f ($present -join ', ')) -ForegroundColor Yellow
        } else {
            Write-Host '  no HARNESS_* env vars set; the harness will fail until they are provided.' -ForegroundColor Yellow
        }
    }

    $cargoArgs = @('test', '--no-fail-fast', '--workspace', '--locked', '--', '--ignored')
    $cargoArgs += @($g.ExtraArgs)
    $cargoArgs += @($g.Tests)

    Write-Host ("  > cargo {0}" -f ($cargoArgs -join ' ')) -ForegroundColor DarkGray
    Push-Location -LiteralPath $script:RepoRoot
    $previousEap = $ErrorActionPreference
    # Windows PowerShell 5.1 can turn native stderr (cargo progress) into a
    # terminating error when ErrorActionPreference is Stop; relax it for cargo.
    $ErrorActionPreference = 'Continue'
    try {
        & cargo @cargoArgs | Out-Host
        $code = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $previousEap
        Pop-Location
    }
    if ($null -eq $code) { $code = 1 }
    return [int]$code
}

# --- argument handling -------------------------------------------------------

if ($Group -eq '') {
    if ($List) {
        Show-GroupList -Names @($Groups.Keys)
    } else {
        Show-GroupList -Names @($Groups.Keys)
        Write-Host ''
        Write-Host 'Dry listing only; no tests were executed.' -ForegroundColor Yellow
        Write-Host 'Run a group with:  powershell -ExecutionPolicy Bypass -File tools\run-ignored-tests.ps1 -Group <name|all>' -ForegroundColor Yellow
        Write-Host 'List explicitly:   powershell -ExecutionPolicy Bypass -File tools\run-ignored-tests.ps1 -List' -ForegroundColor Yellow
    }
    exit 0
}

if ($Group -ne 'all' -and -not $Groups.Contains($Group)) {
    Write-Host ("Unknown group '{0}'. Valid groups: {1}, all" -f $Group, (@($Groups.Keys) -join ', ')) -ForegroundColor Red
    exit 2
}

if ($Group -eq 'all') {
    $selected = @($Groups.Keys)
} else {
    $selected = @($Group)
}

if ($List) {
    Show-GroupList -Names $selected
    exit 0
}

$cargoCmd = Get-Command cargo -ErrorAction SilentlyContinue
if ($null -eq $cargoCmd) {
    Write-Host 'cargo was not found in PATH.' -ForegroundColor Red
    exit 2
}

$script:RepoRoot = Split-Path -Parent $PSScriptRoot
Write-Host ("Repository root: {0}" -f $script:RepoRoot) -ForegroundColor DarkGray

$results = @()
foreach ($name in $selected) {
    $code = Invoke-Group -Name $name
    $results += New-Object psobject -Property @{ Group = $name; ExitCode = $code }
}

Write-Host ''
Write-Host '=== summary ===' -ForegroundColor Cyan
$failed = 0
foreach ($r in $results) {
    if ($r.ExitCode -eq 0) {
        Write-Host ("  {0}: OK" -f $r.Group) -ForegroundColor Green
    } else {
        $failed++
        Write-Host ("  {0}: FAILED (exit {1})" -f $r.Group, $r.ExitCode) -ForegroundColor Red
    }
}

if ($failed -gt 0) {
    exit 1
}
exit 0
