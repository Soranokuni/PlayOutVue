#requires -Version 5.1
<#
.SYNOPSIS
  The whole suite on one PC, with one command: engine, transcoder and Aether, on sample clips.
.DESCRIPTION
  Makes four sample clips, lets the transcoder ingest them, plays a short rundown through the
  real Aether window, saves pictures of what leaves the engine, and stops everything.

  It keeps its own data: everything is under -Root, and Aether runs with AETHER_PROFILE=rig, so
  your settings, rundown and library are never touched. It needs port 5250 free, Node and ffmpeg.
  The screen stays on until it has finished. With -Keep and -NoCheck not after that.
.EXAMPLE
  .\rig.ps1
.EXAMPLE
  .\rig.ps1 -Engine D:\builds\casparcg-fork -Keep     # leaves it open to work in; then .\rig.ps1 -Stop
.EXAMPLE
  .\rig.ps1 -Durations -Media D:\AetherSuite\test-media\xiph     # every length, on real video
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
    # Play whole, trimmed and sub-clips in 25p, 50i and 29.97 and count their frames. About 5 minutes.
    [switch]$Durations,
    # With -Durations: a folder of real video to cut the clips from, one per format found in it.
    # The files are only read. Left out: made-up pictures.
    [string]$Media,
    # A plain <screen/>, as it was here before. With it the engine can lose graphics for some frames while a page loads.
    [switch]$PlainScreen,
    [switch]$Stop
)
Set-StrictMode -Version 2
$ErrorActionPreference = 'Stop'
# Not as defaults above: $PSScriptRoot is still empty there under "powershell -File".
if (-not $Transcoder) { $Transcoder = Join-Path $PSScriptRoot '..\..\PlayoutTranscode\target\release\PlayoutTranscode.exe' }
if (-not $Aether) { $Aether = Join-Path $PSScriptRoot '..\src-tauri\target\x86_64-pc-windows-msvc\release\playout_app.exe' }
. "$PSScriptRoot\webview-storage.ps1"
. "$PSScriptRoot\rig\awake.ps1"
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

if ($Media -and -not $Durations) { throw '-Media goes with -Durations.' }
if ($Media -and -not (Test-Path -LiteralPath $Media -PathType Container)) { throw "Not found: $Media" }

# Whoever looks at the screen must see that nobody is taking these clips by hand.
Add-Type -Namespace Rig -Name Win -MemberDefinition @'
public delegate bool Each(IntPtr w, IntPtr l);
[DllImport("user32.dll")] public static extern bool EnumWindows(Each e, IntPtr l);
[DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr w);
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr w, out uint pid);
[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr w, System.Text.StringBuilder s, int n);
[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr SendMessageTimeout(IntPtr w, uint m, IntPtr a, string text, uint flags, uint ms, out IntPtr r);
'@
$testTitle = 'ΑΥΤΟΜΑΤΗ ΔΟΚΙΜΗ ΣΕ ΕΞΕΛΙΞΗ, μην αγγίζεις - '
function Set-TestTitle([bool]$On) {
    $ids = @($started | Where-Object { $_.name -ne 'transcoder' } | ForEach-Object { $_.id })
    $windows = New-Object Collections.ArrayList
    [void][Rig.Win]::EnumWindows({ param($w, $l) [void]$windows.Add($w); $true }, [IntPtr]::Zero)
    foreach ($w in $windows) {
        $owner = [uint32]0; [void][Rig.Win]::GetWindowThreadProcessId($w, [ref]$owner)
        if ($ids -notcontains [int]$owner -or -not [Rig.Win]::IsWindowVisible($w)) { continue }
        $text = New-Object Text.StringBuilder 512; [void][Rig.Win]::GetWindowText($w, $text, 512)
        $plain = $text.ToString().Replace($testTitle, '')
        if (-not $plain) { continue }
        # WM_SETTEXT with a time limit, so a busy window cannot hold the rig.
        $r = [IntPtr]::Zero; [void][Rig.Win]::SendMessageTimeout($w, 0x000C, [IntPtr]::Zero, $(if ($On) { $testTitle + $plain } else { $plain }), 2, 1000, [ref]$r)
    }
}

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
# Also right for an object with nothing in it, which strict mode stumbles on.
function Test-Has($Object, [string]$Name) { return @($Object.PSObject.Properties | ForEach-Object { $_.Name }) -contains $Name }
function Test-Port([int]$Port) { return [bool](Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue) }

$engineExe = Join-Path $Engine 'casparcg.exe'
foreach ($f in $engineExe, $Transcoder, $Aether) { if (-not (Test-Path -LiteralPath $f)) { throw "Not found: $f" } }
foreach ($t in 'ffmpeg', 'ffprobe', 'node') { if (-not (Get-Command $t -ErrorAction SilentlyContinue)) { throw "$t is not on the PATH." } }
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
$began = Get-Date
$awakeBefore = Set-Awake
$exit = 1
try {
    Write-Host 'Preparing'
    foreach ($d in 'ingest', 'library', 'transcoder', 'logs', 'caspar-log', 'caspar-data', 'engine') { New-Item -ItemType Directory -Force -Path (Join-Path $Root $d) | Out-Null }
    # Aether deploys its templates next to the engine, so the rig plays from a copy of it.
    & robocopy.exe $Engine (Join-Path $Root 'engine') /MIR /XD media log data cef-cache /XF casparcg.config *.bak /NFL /NDL /NJH /NJS /NP | Out-Null
    if ($LASTEXITCODE -ge 8) { throw "Copying the engine failed (robocopy $LASTEXITCODE)." }
    $rootSlash = ConvertTo-Slash $Root
    $screen = if ($PlainScreen) { '<screen/>' } else { '<screen><gpu-texture>true</gpu-texture></screen>' }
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
  <channels><channel><video-mode>$VideoMode</video-mode><consumers>$screen</consumers></channel></channels>
  <controllers><tcp><port>5250</port><protocol>AMCP</protocol></tcp></controllers>
  <osc><default-port>6250</default-port><disable-send-to-amcp-clients>false</disable-send-to-amcp-clients></osc>
</configuration>
"@
    # Templates as this checkout has them, not as the engine build shipped them.
    $templates = Join-Path $Root 'engine\template\playout'
    New-Item -ItemType Directory -Force -Path $templates | Out-Null
    Copy-Item -Path (Join-Path $PSScriptRoot '..\public\templates\playout\*') -Destination $templates -Recurse -Force

    # Name, ffmpeg input, ffmpeg output. Two clips per format: one stays whole, the other is trimmed.
    $tone = { param($hz, $seconds) @('-f', 'lavfi', '-i', "sine=${hz}:r=48000:d=$seconds") }
    $x264 = '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ac', '2'
    $wanted = New-Object Collections.ArrayList
    $colours = 'red', 'green', 'blue', 'purple'
    for ($i = 0; $i -lt 4; $i++) {
        [void]$wanted.Add(@{ Name = "rig-clip-0$($i + 1)"; Ext = '.mp4'; Args = @('-f', 'lavfi', '-i', 'testsrc2=s=1920x1080:r=25:d=40') + (& $tone (300 * ($i + 1)) 40) + @('-vf', "drawbox=0:0:iw:90:$($colours[$i]):fill") + $x264 })
    }
    $formats = @()
    if ($Durations -and -not $Media) {
        $made = [ordered]@{ '25p' = @('25', '', @()); '50i' = @('50', ',tinterlace=interleave_top,setfield=tff', @('-flags', '+ildct+ilme', '-x264-params', 'tff=1')); '2997' = @('30000/1001', '', @()) }
        foreach ($f in $made.Keys) {
            $formats += "rig-dur-$f"
            foreach ($kind in 'whole', 'trim') {
                $bar = if ($kind -eq 'trim') { 'orange' } else { 'white' }
                [void]$wanted.Add(@{ Name = "rig-dur-$f-$kind"; Ext = '.mp4'; Args = @('-f', 'lavfi', '-i', "testsrc2=s=1920x1080:r=$($made[$f][0]):d=10") + (& $tone 500 10) + @('-vf', "drawbox=0:0:iw:90:${bar}:fill$($made[$f][1])") + $made[$f][2] + $x264 })
            }
        }
    }
    if ($Media) {
        $known = @{}
        foreach ($file in @(Get-ChildItem -LiteralPath $Media -File | Where-Object { $_.Extension -match '^\.(y4m|mp4|mov|mxf|mkv|ts|avi)$' } | Sort-Object Name)) {
            $probe = & ffprobe -v quiet -select_streams v:0 -show_entries 'stream=width,height,r_frame_rate,field_order:format=duration' -of json $file.FullName | Out-String | ConvertFrom-Json
            if (-not $probe -or -not (Test-Has $probe 'streams') -or -not @($probe.streams).Count) { continue }
            $v = @($probe.streams)[0]
            $length = if ((Test-Has $probe 'format') -and (Test-Has $probe.format 'duration')) { [double]::Parse($probe.format.duration, [Globalization.CultureInfo]::InvariantCulture) } else { 0 }
            if (-not (Test-Has $v 'height') -or -not (Test-Has $v 'r_frame_rate')) { continue }
            $order = if (Test-Has $v 'field_order') { $v.field_order } else { '' }
            $format = "$($v.height) $($v.r_frame_rate) $(if ($order -match '^(tt|bb|tb|bt)$') { 'i' } else { 'p' })"
            if ($length -lt 9.9 -or $known.ContainsKey($format)) { continue }
            $known[$format] = $file.Name
            # The mark of the file itself is in the name: another film with the same name is another clip.
            $mark = [BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::UTF8.GetBytes("$($file.FullName)|$($file.Length)|$($file.LastWriteTimeUtc.Ticks)"))).Replace('-', '').Substring(0, 6).ToLowerInvariant()
            $name = "rig-real-$mark-" + ($file.BaseName -replace '[^A-Za-z0-9]+', '-')
            $formats += $name
            # Packed anew, never copied: a copied piece starts and ends at its own key frames, not at 10 s.
            $fields = if ($format -like '* i') { @('-flags', '+ildct+ilme', '-x264-params', $(if ($order -match '^b') { 'bff=1' } else { 'tff=1' })) } else { @() }
            $how = @('-map', '0:v:0', '-map', '0:a:0?', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '14', '-pix_fmt', 'yuv420p') + $fields + @('-c:a', 'aac', '-ac', '2')
            # The name goes inside too: two files with the same bytes are one asset to the transcoder.
            foreach ($kind in 'whole', 'trim') {
                [void]$wanted.Add(@{ Name = "$name-$kind"; Ext = '.mp4'; Args = @('-i', "`"$($file.FullName)`"", '-t', '10') + $how + @('-metadata', "title=$name-$kind") })
            }
        }
        if (-not $formats.Count) { throw "No video of 10 s or more in $Media." }
        foreach ($f in $known.Keys) { Write-Host "  $f from $($known[$f])" }
    }
    $jobs = New-Object Collections.ArrayList
    foreach ($w in $wanted) {
        $clip = Join-Path $Root "ingest\$($w.Name)$($w.Ext)"
        if (Test-Path -LiteralPath $clip) { continue }
        # Written beside the watch folder and moved in whole, as a finished copy.
        $tmp = Join-Path $Root "$($w.Name).tmp$($w.Ext)"
        $p = Start-Process ffmpeg -PassThru -WindowStyle Hidden -ArgumentList (@('-v', 'error', '-y') + $w.Args + "`"$tmp`"")
        $null = $p.Handle
        # Four at a time: each one takes a few processors.
        [void]$jobs.Add([pscustomobject]@{ Process = $p; Temp = $tmp; Clip = $clip })
        while (@($jobs | Where-Object { -not $_.Process.HasExited }).Count -ge 4) { Start-Sleep -Milliseconds 200 }
    }
    foreach ($j in $jobs) {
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
    # A transcoder that was ended leaves its lock, and Windows gives the number in it to another program.
    $oldLock = Join-Path $Root 'transcoder\playout-transcode.lock'
    if (Test-Path -LiteralPath $oldLock) {
        $holder = Get-Process -Id ([int](Get-Content -LiteralPath $oldLock -TotalCount 1)) -ErrorAction SilentlyContinue
        if ($holder -and $holder.ProcessName -like 'PlayoutTranscode*') { throw "A transcoder (pid $($holder.Id)) still uses $Root." }
        Remove-Item -LiteralPath $oldLock
    }
    $transcoderExe = (Resolve-Path -LiteralPath $Transcoder).Path
    [void](Start-Part 'transcoder' $transcoderExe @('--data-dir', "`"$(Join-Path $Root 'transcoder')`"", 'run') (Split-Path -Parent $transcoderExe))
    $api = "http://127.0.0.1:$TranscoderPort"
    $health = Wait-Until 'the transcoder' 30 { Invoke-RestMethod "$api/api/health" -TimeoutSec 2 }
    # Without ffmpeg it answers, but takes in nothing: say so now, not after a long wait.
    if ((Test-Has $health 'toolchain_ready') -and -not $health.toolchain_ready) { throw "This transcoder has no ffmpeg (folder Requirements beside it): $transcoderExe" }
    $assets = Wait-Until 'the sample clips to be ready' $(if ($Durations) { 600 } else { 240 }) {
        $a = @(Invoke-RestMethod "$api/api/v2/assets" -TimeoutSec 3 | ForEach-Object { $_ })
        $done = @($a | Where-Object { $_.status -ne 'processing' } | ForEach-Object { $_.display_name })
        if (-not @($wanted | Where-Object { $n = $_.Name; -not @($done | Where-Object { $_ -eq $n -or $_ -like "$n.*" }).Count }).Count) { , $a }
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
        casparAutoStart = $false; casparAutoStartIsTheOperators = $true; casparAutoRelaunchOnCrash = $false; playoutAutoRestart = $false; relaunchCountdownS = 0
    }
    $items = New-Object 'Collections.Generic.Dictionary[string,string]'
    $items['settings'] = ($settings | ConvertTo-Json -Compress)
    [Aether.WebViewStorage]::Write((Join-Path $env:LOCALAPPDATA "$identifier\EBWebView\Default\Local Storage\leveldb"), 'http://tauri.localhost', $items)

    $env:AETHER_PROFILE = $profileName
    $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-port=$DebugPort"
    try { $aetherProcess = Start-Part 'aether' (Resolve-Path -LiteralPath $Aether).Path @() $Root }
    finally { Remove-Item Env:AETHER_PROFILE, Env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS }
    [void](Wait-Until 'Aether to use the rig profile' 30 { Test-Path -LiteralPath (Join-Path $env:APPDATA "$identifier\runtime_config.json") })
    [void](Wait-Until 'the Aether window' 60 { Test-Port $DebugPort })

    if (-not $NoCheck) { Set-TestTitle $true }
    if ($NoCheck) { $exit = 0 }
    elseif ($Durations) {
        Write-Host 'Playing, and counting frames'
        $out = Join-Path $Root ('out\durations-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
        & node (Join-Path $PSScriptRoot 'rig\durations.mjs') $DebugPort $api $VideoMode $out ($formats -join ',')
        $exit = $LASTEXITCODE
        Write-Host "Every number: $(Join-Path $out 'durations.json')"
    }
    elseif ($Bench) {
        Write-Host 'Measuring'
        & node (Join-Path $PSScriptRoot 'rig\bench.mjs') $DebugPort $Root $api
        $exit = $LASTEXITCODE
        Write-Host "Numbers: $(Join-Path $Root 'out\bench.json')"
    }
    else {
        Write-Host 'Playing'
        $out = Join-Path $Root ('out\' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
        & node (Join-Path $PSScriptRoot 'rig\smoke.mjs') $DebugPort (Join-Path $Root 'library') $out $aetherProcess.Id
        $exit = $LASTEXITCODE
        Write-Host "Pictures and result.json: $out"
    }
} catch {
    Write-Host "RIG FAILED: $($_.Exception.Message)" -ForegroundColor Red
    $exit = 1
} finally {
    if ($Keep) { Set-TestTitle $false }
    if ($Keep -or $NoCheck) { Write-Host "Left running. Stop it with: .\rig.ps1 -Stop -Root $Root" } else { Write-Host 'Stopping'; Stop-Rig }
    [void](Set-Awake $awakeBefore)
}
$standby = Get-Standby $began
if ($standby) { Write-Host "RIG FAILED: this round does not count, the PC was in standby (screen off) at $standby." -ForegroundColor Red; $exit = 1 }
Write-Host ("{0:0} s" -f $total.Elapsed.TotalSeconds)
exit $exit
