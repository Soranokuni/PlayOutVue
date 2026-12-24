#requires -Version 5.1
<#
.SYNOPSIS
  The whole suite on one PC, with one command: engine, transcoder and Aether, on sample clips.
.DESCRIPTION
  Makes four sample clips, lets the transcoder ingest them, plays a short rundown through the
  real Aether window, saves pictures of what leaves the engine, and stops everything.

  It keeps its own data: everything is under -Root, and Aether runs with AETHER_PROFILE=rig, so
  your settings, rundown and library are never touched. It needs port 5250 free, Node and ffmpeg.
.EXAMPLE
  .\rig.ps1
.EXAMPLE
  .\rig.ps1 -Engine D:\builds\casparcg-fork -Keep     # leaves it open to work in; then .\rig.ps1 -Stop
#>
[CmdletBinding()]
param(
    # Folder of a build of our CasparCG fork. The stock 2.5.x crashes on the ARM laptop.
    [string]$Engine = 'D:\AetherSuite\CasparCG',
    # Left out: the release builds of the two checkouts, side by side.
    [string]$Transcoder,
    [string]$Aether,
    # A folder of its own; it is made if it does not exist.
    [string]$Root = 'D:\aether-rig',
    [string]$VideoMode = '1080i5000',
    [int]$TranscoderPort = 4363,
    [int]$DebugPort = 9333,
    # Leave everything running after the check.
    [switch]$Keep,
    # Start everything but play nothing.
    [switch]$NoCheck,
    # Measure Take, graphics, 1,000 files and 300 rows instead of the short check.
    [switch]$Bench,
    [switch]$Stop
)
Set-StrictMode -Version 2
$ErrorActionPreference = 'Stop'
# Not as defaults above: $PSScriptRoot is still empty there under "powershell -File".
if (-not $Transcoder) { $Transcoder = Join-Path $PSScriptRoot '..\..\PlayoutTranscode\target\release\PlayoutTranscode.exe' }
if (-not $Aether) { $Aether = Join-Path $PSScriptRoot '..\src-tauri\target\x86_64-pc-windows-msvc\release\playout_app.exe' }
. "$PSScriptRoot\webview-storage.ps1"
$profileName = 'rig'
$identifier = "com.playout.client.$profileName"
$Root = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Root)
$state = Join-Path $Root 'running.json'
$utf8 = New-Object Text.UTF8Encoding $false
function Write-Text([string]$Path, [string]$Text) { [IO.File]::WriteAllText($Path, $Text, $utf8) }
function ConvertTo-Slash([string]$Path) { return $Path.Replace('\', '/') }

function Stop-Rig {
    if (-not (Test-Path -LiteralPath $state)) { return }
    # Into a variable first: 5.1 sends a JSON list down a pipe as one thing.
    $parts = Get-Content -LiteralPath $state -Raw | ConvertFrom-Json
    $left = @()
    foreach ($p in $parts) {
        # The start time is checked too: Windows reuses process ids.
        $live = Get-Process -Id $p.id -ErrorAction SilentlyContinue
        if ($live -and [Math]::Abs(($live.StartTime.ToUniversalTime() - ([DateTime]$p.started).ToUniversalTime()).TotalSeconds) -lt 2) {
            # Not through a pipe: in 5.1 anything taskkill says on stderr would end this script here.
            Start-Process taskkill.exe -ArgumentList '/PID', $p.id, '/T', '/F' -WindowStyle Hidden -Wait
            # It answers before Windows has let go of the process: an engine that played for an hour took over 5 s.
            $end = (Get-Date).AddSeconds(20)
            while ((Get-Process -Id $p.id -ErrorAction SilentlyContinue) -and (Get-Date) -lt $end) { Start-Sleep -Milliseconds 100 }
            if (Get-Process -Id $p.id -ErrorAction SilentlyContinue) { Write-Warning "Could not stop $($p.name) (pid $($p.id))."; $left += $p; continue }
            Write-Host "  stopped $($p.name)"
        }
    }
    # What is still alive stays on the list, for the next try.
    if ($left.Count) { Write-Text $state (ConvertTo-Json @($left)); throw 'Some parts of the rig are still running.' }
    Remove-Item -LiteralPath $state
}
if ($Stop) { Stop-Rig; return }

$started = New-Object Collections.ArrayList
function Start-Part([string]$Name, [string]$File, [string[]]$Arguments, [string]$WorkingDirectory) {
    $a = @{ FilePath = $File; WorkingDirectory = $WorkingDirectory; PassThru = $true
        RedirectStandardOutput = (Join-Path $Root "logs\$Name.out.log"); RedirectStandardError = (Join-Path $Root "logs\$Name.err.log") }
    if ($Arguments) { $a['ArgumentList'] = $Arguments }
    if ($Name -eq 'transcoder') { $a['WindowStyle'] = 'Hidden' }
    $p = Start-Process @a
    [void]$started.Add([ordered]@{ name = $Name; id = $p.Id; started = $p.StartTime.ToString('o') })
    Write-Text $state (ConvertTo-Json @($started))
    Write-Host "  started $Name (pid $($p.Id))"
    return $p
}
function Wait-Until([string]$What, [int]$Seconds, [scriptblock]$Probe) {
    $end = (Get-Date).AddSeconds($Seconds)
    while ((Get-Date) -lt $end) { try { $r = & $Probe; if ($r) { return $r } } catch { }; Start-Sleep -Milliseconds 300 }
    throw "Gave up after $Seconds s waiting for $What. Logs: $(Join-Path $Root 'logs')"
}
function Test-Port([int]$Port) { return [bool](Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue) }

$engineExe = Join-Path $Engine 'casparcg.exe'
foreach ($f in $engineExe, $Transcoder, $Aether) { if (-not (Test-Path -LiteralPath $f)) { throw "Not found: $f" } }
foreach ($t in 'ffmpeg', 'node') { if (-not (Get-Command $t -ErrorAction SilentlyContinue)) { throw "$t is not on the PATH." } }
# Without profile support Aether would open on the operator's own data. Look before starting it.
if (-not [Text.Encoding]::ASCII.GetString([IO.File]::ReadAllBytes((Resolve-Path -LiteralPath $Aether).Path)).Contains('AETHER_PROFILE')) { throw "This Aether has no AETHER_PROFILE support, so it would use your real settings and rundown: $Aether" }

# The rig mirrors into $Root\engine, so $Root has to be a folder of its own.
$Root = [IO.Path]::GetFullPath($Root).TrimEnd('\')
$Engine = (Resolve-Path -LiteralPath $Engine).ProviderPath.TrimEnd('\')
$marker = Join-Path $Root '.aether-rig'
if ($Root.Length -le 3) { throw "-Root must be a folder of its own, not a drive: $Root" }
if ("$Root\".StartsWith("$Engine\", 'OrdinalIgnoreCase') -or "$Engine\".StartsWith("$Root\", 'OrdinalIgnoreCase')) { throw "-Root and -Engine must not be inside one another: $Root, $Engine" }
if ((Test-Path -LiteralPath $Root) -and -not (Test-Path -LiteralPath $marker) -and @(Get-ChildItem -LiteralPath $Root -Force).Count) { throw "-Root holds files the rig did not make: $Root. Give an empty folder, or one that does not exist yet." }
Stop-Rig
# Two Aethers on one engine: the second is read-only, and the first could act on the rig's engine.
$other = $null
if ([Threading.Mutex]::TryOpenExisting('Local\PlayOutVue_Instance_Port_5250', [ref]$other)) { $other.Dispose(); throw 'Another Aether is open. Close it and run this again.' }
New-Item -ItemType Directory -Force -Path $Root | Out-Null
Write-Text $marker 'Made by scripts/rig.ps1. Everything in this folder can be deleted.'
foreach ($port in 5250, $TranscoderPort, $DebugPort) { if (Test-Port $port) { throw "Port $port is in use. Close the program that holds it (Get-NetTCPConnection -LocalPort $port) and run this again." } }

$total = [Diagnostics.Stopwatch]::StartNew()
$exit = 1
try {
    Write-Host 'Preparing'
    foreach ($d in 'ingest', 'library', 'transcoder', 'logs', 'caspar-log', 'caspar-data', 'engine') { New-Item -ItemType Directory -Force -Path (Join-Path $Root $d) | Out-Null }
    # Aether deploys its templates next to the engine, so the rig plays from a copy of it.
    & robocopy.exe $Engine (Join-Path $Root 'engine') /MIR /XD media log data cef-cache /XF casparcg.config *.bak /NFL /NDL /NJH /NJS /NP | Out-Null
    if ($LASTEXITCODE -ge 8) { throw "Copying the engine failed (robocopy $LASTEXITCODE)." }
    $rootSlash = ConvertTo-Slash $Root
    Write-Text (Join-Path $Root 'engine\casparcg.config') @"
<?xml version="1.0" encoding="utf-8"?>
<configuration>
  <paths>
    <media-path>$rootSlash/library/</media-path>
    <log-path>$rootSlash/caspar-log/</log-path>
    <data-path>$rootSlash/caspar-data/</data-path>
    <template-path>$rootSlash/engine/template/</template-path>
  </paths>
  <lock-clear-phrase>secret</lock-clear-phrase>
  <channels><channel><video-mode>$VideoMode</video-mode><consumers><screen/></consumers></channel></channels>
  <controllers><tcp><port>5250</port><protocol>AMCP</protocol></tcp></controllers>
  <osc><default-port>6250</default-port><disable-send-to-amcp-clients>false</disable-send-to-amcp-clients></osc>
</configuration>
"@
    # Templates as this checkout has them, not as the engine build shipped them.
    $templates = Join-Path $Root 'engine\template\playout'
    New-Item -ItemType Directory -Force -Path $templates | Out-Null
    Copy-Item -Path (Join-Path $PSScriptRoot '..\public\templates\playout\*') -Destination $templates -Recurse -Force

    $clips = @(1..4 | ForEach-Object { Join-Path $Root "ingest\rig-clip-0$_.mp4" })
    $colours = 'red', 'green', 'blue', 'purple'
    $jobs = for ($i = 0; $i -lt 4; $i++) {
        if (Test-Path -LiteralPath $clips[$i]) { continue }
        # Written beside the watch folder and moved in whole, as a finished copy.
        $tmp = Join-Path $Root "rig-clip-$i.tmp.mp4"
        $p = Start-Process ffmpeg -PassThru -WindowStyle Hidden -ArgumentList @('-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=1920x1080:r=25:d=40', '-f', 'lavfi', '-i', "sine=$(300 * ($i + 1)):r=48000:d=40",
            '-vf', "drawbox=0:0:iw:90:$($colours[$i]):fill", '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ac', '2', $tmp)
        $null = $p.Handle
        [pscustomobject]@{ Process = $p; Temp = $tmp; Clip = $clips[$i] }
    }
    foreach ($j in @($jobs)) {
        if (-not $j) { continue }
        $j.Process.WaitForExit()
        if ($j.Process.ExitCode) { throw "ffmpeg could not make $($j.Clip)." }
        Move-Item -LiteralPath $j.Temp -Destination $j.Clip
    }

    $config = Join-Path $Root 'transcoder\config.toml'
    Write-Text $config @"
version = 1
initialized = true

[paths]
watch_folder = "$rootSlash/ingest"
target_folder = "$rootSlash/library"

[server]
web_port = $TranscoderPort
bind_address = "127.0.0.1"

[ingestion]
settle_secs = 1
poll_secs = 2
"@

    Write-Host 'Starting'
    $transcoderExe = (Resolve-Path -LiteralPath $Transcoder).Path
    [void](Start-Part 'transcoder' $transcoderExe @('--data-dir', (Join-Path $Root 'transcoder'), 'run') (Split-Path -Parent $transcoderExe))
    $api = "http://127.0.0.1:$TranscoderPort"
    $health = Wait-Until 'the transcoder' 30 { Invoke-RestMethod "$api/api/health" -TimeoutSec 2 }
    $assets = Wait-Until 'the sample clips to be ready' 240 {
        $a = @(Invoke-RestMethod "$api/api/v2/assets" -TimeoutSec 3 | ForEach-Object { $_ })
        if ($a.Count -ge 4 -and -not @($a | Where-Object { $_.status -eq 'processing' }).Count) { , $a }
    }
    Write-Host "  transcoder $($health.version), $(@($assets | Where-Object { $_.status -eq 'ready' }).Count) clips ready"

    [void](Start-Part 'engine' (Join-Path $Root 'engine\casparcg.exe') @() (Join-Path $Root 'engine'))
    [void](Wait-Until 'the engine' 40 { Test-Port 5250 })

    # A clean profile every time, so one run cannot colour the next.
    foreach ($base in $env:APPDATA, $env:LOCALAPPDATA) {
        $dir = Join-Path $base $identifier
        if ($dir.EndsWith(".client.$profileName") -and (Test-Path -LiteralPath $dir)) { Remove-Item -LiteralPath $dir -Recurse -Force }
    }
    $settings = [ordered]@{
        ingestorApiBaseUrl = $api; localMediaPath = "$rootSlash/library"
        casparcgExecutablePath = (Join-Path $Root 'engine\casparcg.exe'); casparcgConfigFilename = 'casparcg.config'
        casparAutoStart = $false; casparAutoRelaunchOnCrash = $false; playoutAutoRestart = $false; relaunchCountdownS = 0
    }
    $items = New-Object 'Collections.Generic.Dictionary[string,string]'
    $items['settings'] = ($settings | ConvertTo-Json -Compress)
    [Aether.WebViewStorage]::Write((Join-Path $env:LOCALAPPDATA "$identifier\EBWebView\Default\Local Storage\leveldb"), 'http://tauri.localhost', $items)

    $env:AETHER_PROFILE = $profileName
    $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-port=$DebugPort"
    try { [void](Start-Part 'aether' (Resolve-Path -LiteralPath $Aether).Path @() $Root) }
    finally { Remove-Item Env:AETHER_PROFILE, Env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS }
    [void](Wait-Until 'Aether to use the rig profile' 30 { Test-Path -LiteralPath (Join-Path $env:APPDATA "$identifier\runtime_config.json") })
    [void](Wait-Until 'the Aether window' 60 { Test-Port $DebugPort })

    if ($NoCheck) { $exit = 0 }
    elseif ($Bench) {
        Write-Host 'Measuring'
        & node (Join-Path $PSScriptRoot 'rig\bench.mjs') $DebugPort $Root $api
        $exit = $LASTEXITCODE
        Write-Host "Numbers: $(Join-Path $Root 'out\bench.json')"
    }
    else {
        Write-Host 'Playing'
        $out = Join-Path $Root ('out\' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
        & node (Join-Path $PSScriptRoot 'rig\smoke.mjs') $DebugPort (Join-Path $Root 'library') $out
        $exit = $LASTEXITCODE
        Write-Host "Pictures and result.json: $out"
    }
} catch {
    Write-Host "RIG FAILED: $($_.Exception.Message)" -ForegroundColor Red
    $exit = 1
} finally {
    if ($Keep -or $NoCheck) { Write-Host "Left running. Stop it with: .\rig.ps1 -Stop -Root $Root" } else { Write-Host 'Stopping'; Stop-Rig }
}
Write-Host ("{0:0} s" -f $total.Elapsed.TotalSeconds)
exit $exit
