#requires -Version 5.1
<#
.SYNOPSIS
  Measures a playout PC without installing or changing anything.
.DESCRIPTION
  Read-only. Collects the PC's hardware, the versions of Aether, PlayoutTranscode and
  CasparCG, a cleaned copy of casparcg.config, how the age badge is set, and the numbers the 4.0 work is held to:
  start-up time, CPU idle and on air, memory, Take response and missed channel ticks.

  To CasparCG it sends only VERSION, INFO, QUEUE <layer> INFO and EVENTS (see Invoke-Amcp).
  It writes only inside -OutDir. Works in Windows PowerShell 5.1, no administrator needed.
.EXAMPLE
  .\measure.ps1
.EXAMPLE
  .\measure.ps1 -NonInteractive -Phases facts,onair -OnAirSeconds 120
.EXAMPLE
  .\measure.ps1 -Phases facts,long -LongMinutes 60
#>
[CmdletBinding()]
param(
    [string]$OutDir,
    [string[]]$Phases = @('facts', 'startup', 'idle', 'onair', 'take'),
    [int]$IdleSeconds = 60,
    [int]$OnAirSeconds = 300,
    [int]$LongMinutes = 60,
    [int]$TakeCount = 5,
    [int]$SampleSeconds = 5,
    [int]$Channel = 1,
    [int]$VideoLayer = 10,
    [string]$AmcpHost = '127.0.0.1',
    [int]$AmcpPort = 5250,
    [string]$AetherExe = 'playout_app.exe',
    [string]$CasparConfig,
    [string]$RuntimeConfig = (Join-Path $env:APPDATA 'com.playout.client\runtime_config.json'),
    [string]$TranscoderUrl,
    [switch]$NonInteractive
)

Set-StrictMode -Version 2
$ErrorActionPreference = 'Stop'
# "powershell -File" hands a comma list over as one string.
$Phases = @($Phases | ForEach-Object { $_ -split ',' } | ForEach-Object { $_.Trim().ToLowerInvariant() } | Where-Object { $_ })
$known = 'facts', 'startup', 'idle', 'onair', 'take', 'long'
foreach ($p in $Phases) { if ($known -notcontains $p) { throw "Unknown phase '$p'. Use: $($known -join ', ')" } }

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
if (-not $OutDir) { $OutDir = Join-Path $PSScriptRoot "results\$stamp" }
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$OutDir = (Resolve-Path -LiteralPath $OutDir).Path
[Threading.Thread]::CurrentThread.CurrentCulture = [Globalization.CultureInfo]::InvariantCulture
$cores = [Environment]::ProcessorCount
$invariant = [Globalization.CultureInfo]::InvariantCulture
$report = [ordered]@{ schema = 1; takenAt = (Get-Date).ToString('s'); notes = @() }

function Write-Step([string]$Text) { Write-Host ''; Write-Host "== $Text" -ForegroundColor Cyan }
function Add-Note([string]$Text) { $Text = Hide-Personal $Text; $script:report.notes += $Text; Write-Host "   ! $Text" -ForegroundColor Yellow }
function Read-Go([string]$Text) {
    # Returns $false when the operator types "n": that part is skipped.
    if ($NonInteractive) { return $true }
    Write-Host ''
    $answer = Read-Host "$Text`n   [Enter = συνέχεια, n = παράλειψη]"
    return ($answer.Trim() -notmatch '^(n|ν|ο|οχι|όχι)$')
}
function Get-Safe([scriptblock]$Block, $Default = $null) { try { & $Block } catch { $Default } }
function Hide-Personal([string]$Text) {
    if (-not $Text) { return $Text }
    $Text = $Text -replace '(?i)([a-z]:[\\/]+users[\\/]+)[^\\/<>"]+', '$1***'
    if ($env:COMPUTERNAME) { $Text = $Text -replace [regex]::Escape($env:COMPUTERNAME), '***' }
    return $Text
}
function Save-Text([string]$Name, [string]$Text) {
    [IO.File]::WriteAllText((Join-Path $OutDir $Name), $Text, (New-Object Text.UTF8Encoding $true))
}

# --- CasparCG, read-only ------------------------------------------------------------------
$script:amcp = $null
function Open-Amcp {
    Close-Amcp
    try {
        $client = New-Object Net.Sockets.TcpClient
        $wait = $client.BeginConnect($AmcpHost, $AmcpPort, $null, $null)
        if (-not $wait.AsyncWaitHandle.WaitOne(1500)) { $client.Close(); return $false }
        $client.EndConnect($wait)
        $client.ReceiveTimeout = 2000; $client.SendTimeout = 2000; $client.NoDelay = $true
        $stream = $client.GetStream()
        $script:amcp = @{ Client = $client; Stream = $stream; Reader = (New-Object IO.StreamReader($stream, [Text.Encoding]::UTF8)) }
        return $true
    } catch { return $false }
}
function Close-Amcp { if ($script:amcp) { $script:amcp.Client.Close(); $script:amcp = $null } }
function Invoke-Amcp([string]$Command) {
    # The only gate to the engine: nothing that could change the picture gets through.
    if ($Command -notmatch '^(VERSION|INFO|QUEUE \d+-\d+ INFO|EVENTS \d+-\d+( \d+)?)$') { throw "Refused AMCP command: $Command" }
    if (-not $script:amcp -and -not (Open-Amcp)) { return $null }
    try {
        $bytes = [Text.Encoding]::UTF8.GetBytes("$Command`r`n")
        $script:amcp.Stream.Write($bytes, 0, $bytes.Length)
        $reader = $script:amcp.Reader
        $status = $reader.ReadLine()
        $lines = @()
        if ($status -match '^200') { while ($true) { $l = $reader.ReadLine(); if (-not $l) { break }; $lines += $l } }
        elseif ($status -match '^(201|400)') { $lines += $reader.ReadLine() }
        return [pscustomobject]@{ Code = [int]($status.Substring(0, 3)); Lines = $lines }
    } catch { Close-Amcp; return $null }
}
function Get-ChannelTick {
    # Only our fork answers this. A stock engine says 400 and the tick numbers stay empty.
    $r = Invoke-Amcp "QUEUE $Channel-$VideoLayer INFO"
    $at = [Diagnostics.Stopwatch]::GetTimestamp()
    if (-not $r -or $r.Code -ne 201) { return $null }
    $j = $r.Lines[0] | ConvertFrom-Json
    $tag = $null; if ($j.foreground) { $tag = $j.foreground.tag }
    return [pscustomobject]@{ Frame = [int64]$j.frame; Stamp = $at; Instance = $j.instance; Tag = $tag }
}
function Get-Events([int64]$Since = 0) {
    $r = Invoke-Amcp "EVENTS $Channel-$VideoLayer $Since"
    if (-not $r -or $r.Code -ne 201) { return $null }
    return ($r.Lines[0] | ConvertFrom-Json)
}

# --- Processes ----------------------------------------------------------------------------
$transcoderExe = 'PlayoutTranscode.exe'
function Get-ProcessTable {
    $map = @{}
    foreach ($p in Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId, Name, CreationDate, KernelModeTime, UserModeTime, WorkingSetSize, PrivatePageCount) {
        $map[[int]$p.ProcessId] = $p
    }
    return $map
}
function Get-Group($Table, [string]$RootName) {
    # The named processes and everything they started (WebView2, CEF, ffmpeg).
    # CasparCG can be a child of Aether, so a walk never enters another group's root.
    $roots = @($AetherExe, 'casparcg.exe', $transcoderExe) | Where-Object { $_ -ne $RootName }
    $children = @{}
    foreach ($p in $Table.Values) {
        $parent = [int]$p.ParentProcessId
        if (-not $children.ContainsKey($parent)) { $children[$parent] = New-Object Collections.ArrayList }
        [void]$children[$parent].Add($p)
    }
    $seen = @{}; $queue = New-Object Collections.Queue
    foreach ($p in $Table.Values) { if ($p.Name -eq $RootName) { $queue.Enqueue($p) } }
    while ($queue.Count) {
        $p = $queue.Dequeue(); $id = [int]$p.ProcessId
        if ($seen.ContainsKey($id)) { continue }
        $seen[$id] = $p
        if ($children.ContainsKey($id)) {
            foreach ($c in $children[$id]) {
                if ($roots -notcontains $c.Name -and $c.CreationDate -ge $p.CreationDate) { $queue.Enqueue($c) }
            }
        }
    }
    return $seen
}
function Get-CpuTicks($Group, $Before) {
    # 100 ns units used since the previous snapshot by processes present in both.
    $sum = [double]0
    foreach ($id in $Group.Keys) {
        if ($Before.ContainsKey($id) -and $Before[$id].CreationDate -eq $Group[$id].CreationDate) {
            $sum += ([double]$Group[$id].KernelModeTime + [double]$Group[$id].UserModeTime) - ([double]$Before[$id].KernelModeTime + [double]$Before[$id].UserModeTime)
        }
    }
    return $sum
}
function Get-IdleClock {
    # 100 ns units, averaged over all cores. Class names are the same on every Windows language.
    $p = Get-CimInstance Win32_PerfRawData_PerfOS_Processor -Filter "Name='_Total'"
    return @{ Idle = [double]$p.PercentIdleTime; At = [double]$p.Timestamp_Sys100NS }
}
function Get-GpuByPid {
    $out = @{}
    $rows = Get-Safe { Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine -Filter 'UtilizationPercentage > 0' } @()
    foreach ($r in @($rows)) {
        if ($r -and $r.Name -match '^pid_(\d+)_.*engtype_(.+)$') {
            $key = '{0}|{1}' -f $Matches[1], $Matches[2]
            if (-not $out.ContainsKey($key)) { $out[$key] = [double]0 }
            $out[$key] += [double]$r.UtilizationPercentage
        }
    }
    return $out
}
function Get-Stat([double[]]$Values) {
    if ($null -eq $Values -or $Values.Count -eq 0) { return $null }
    $s = @($Values | Sort-Object)
    $p95 = $s[[Math]::Min($s.Count - 1, [int][Math]::Ceiling($s.Count * 0.95) - 1)]
    return [ordered]@{ avg = [Math]::Round(($s | Measure-Object -Average).Average, 1); p95 = [Math]::Round($p95, 1); max = [Math]::Round($s[-1], 1) }
}

function Measure-Window([string]$Label, [int]$Seconds, [int]$Every = $SampleSeconds) {
    $groups = [ordered]@{ aether = $AetherExe; casparcg = 'casparcg.exe'; transcoder = $transcoderExe }
    $rows = New-Object Collections.ArrayList
    $freq = [double][Diagnostics.Stopwatch]::Frequency
    $idle0 = Get-IdleClock; $n = 0
    $before = Get-ProcessTable; $t0 = [Diagnostics.Stopwatch]::GetTimestamp()
    $tick0 = Get-ChannelTick; $firstTick = $tick0; $lastTick = $tick0
    $begin = [Diagnostics.Stopwatch]::StartNew()
    while ($begin.Elapsed.TotalSeconds -lt $Seconds) {
        Start-Sleep -Milliseconds ([Math]::Max(200, [Math]::Min($Every, $Seconds - $begin.Elapsed.TotalSeconds) * 1000))
        $now = Get-ProcessTable; $t1 = [Diagnostics.Stopwatch]::GetTimestamp()
        # The GPU query is the slow one, so it runs on every third sample.
        $gpu = $null; if ($n % 3 -eq 0) { $gpu = Get-GpuByPid }; $n++
        $elapsed = ($t1 - $t0) / $freq
        $row = [ordered]@{ phase = $Label; second = [Math]::Round($begin.Elapsed.TotalSeconds, 1) }
        $idle1 = Get-IdleClock
        $row['cpu_total'] = [Math]::Round([Math]::Max([double]0, [Math]::Min([double]100, 100 * (1 - ($idle1.Idle - $idle0.Idle) / ($idle1.At - $idle0.At)))), 2)
        $idle0 = $idle1
        foreach ($g in $groups.Keys) {
            $set = Get-Group $now $groups[$g]
            $row["cpu_$g"] = [Math]::Round(100 * (Get-CpuTicks $set $before) / ($elapsed * $cores * 1e7), 2)
            $ws = [double]0; $priv = [double]0; $g3d = [double]0; $gdec = [double]0
            foreach ($id in $set.Keys) {
                $ws += $set[$id].WorkingSetSize; $priv += $set[$id].PrivatePageCount
                if ($gpu -and $gpu.ContainsKey("$id|3D")) { $g3d += $gpu["$id|3D"] }
                if ($gpu -and $gpu.ContainsKey("$id|VideoDecode")) { $gdec += $gpu["$id|VideoDecode"] }
            }
            $row["mb_$g"] = [Math]::Round($ws / 1MB, 0); $row["mbprivate_$g"] = [Math]::Round($priv / 1MB, 0)
            $row["gpu3d_$g"] = $(if ($gpu) { [Math]::Round($g3d, 1) }); $row["gpudec_$g"] = $(if ($gpu) { [Math]::Round($gdec, 1) })
        }
        # This script plus the Windows service that answers its queries.
        $self = @{}; foreach ($id in $now.Keys) { if ($id -eq $PID -or $now[$id].Name -eq 'WmiPrvSE.exe') { $self[$id] = $now[$id] } }
        $row['cpu_script'] = [Math]::Round(100 * (Get-CpuTicks $self $before) / ($elapsed * $cores * 1e7), 2)
        $row['ticks_per_s'] = $null
        $tick1 = Get-ChannelTick
        if ($tick0 -and $tick1 -and $tick0.Instance -eq $tick1.Instance) {
            $row['ticks_per_s'] = [Math]::Round(($tick1.Frame - $tick0.Frame) / (($tick1.Stamp - $tick0.Stamp) / $freq), 3)
            $lastTick = $tick1
        }
        [void]$rows.Add([pscustomobject]$row)
        $before = $now; $t0 = $t1; $tick0 = $tick1
        Write-Progress -Activity "Μέτρηση: $Label" -Status ('{0:0} / {1} δευτ.' -f $begin.Elapsed.TotalSeconds, $Seconds) -PercentComplete ([Math]::Min(100, 100 * $begin.Elapsed.TotalSeconds / $Seconds))
    }
    Write-Progress -Activity "Μέτρηση: $Label" -Completed
    $csv = $rows | ConvertTo-Csv -NoTypeInformation
    Save-Text "samples-$Label.csv" (($csv -join "`r`n") + "`r`n")

    $result = [ordered]@{ seconds = [Math]::Round($begin.Elapsed.TotalSeconds, 0); samples = $rows.Count }
    foreach ($name in @($rows[0].PSObject.Properties.Name | Where-Object { $_ -notin 'phase', 'second', 'ticks_per_s' })) {
        $result[$name] = Get-Stat ([double[]]@($rows | ForEach-Object { $_.$name } | Where-Object { $null -ne $_ }))
    }
    foreach ($g in $groups.Keys) {
        $result["mb_${g}_first"] = $rows[0]."mbprivate_$g"; $result["mb_${g}_last"] = $rows[$rows.Count - 1]."mbprivate_$g"
    }
    if ($firstTick -and $lastTick -and $lastTick.Frame -gt $firstTick.Frame -and $firstTick.Instance -eq $lastTick.Instance) {
        $secs = ($lastTick.Stamp - $firstTick.Stamp) / $freq
        $rate = ($lastTick.Frame - $firstTick.Frame) / $secs
        $nominal = @(23.976, 24, 25, 29.97, 30, 50, 59.94, 60) | Sort-Object { [Math]::Abs($_ - $rate) } | Select-Object -First 1
        $result['channel_ticks'] = [ordered]@{
            per_second = [Math]::Round($rate, 3); nominal = $nominal
            missed = [Math]::Max(0, [int][Math]::Round($nominal * $secs - ($lastTick.Frame - $firstTick.Frame)))
        }
    }
    return $result
}

# --- Phases -------------------------------------------------------------------------------
$settings = Get-Safe { Get-Content -LiteralPath $RuntimeConfig -Raw -Encoding UTF8 | ConvertFrom-Json }
function Get-Setting([string]$Name) {
    # By name only, so a token or a key in that file can never reach the report.
    if ($settings -and (@($settings.PSObject.Properties | ForEach-Object { $_.Name }) -contains $Name)) { return $settings.$Name }
    return $null
}
function Get-ExeFacts([string]$Path) {
    if (-not $Path -or -not (Test-Path -LiteralPath $Path)) { return $null }
    $i = Get-Item -LiteralPath $Path
    return [ordered]@{
        path = Hide-Personal $i.FullName; version = $i.VersionInfo.ProductVersion; bytes = $i.Length
        modified = $i.LastWriteTime.ToString('s'); sha256 = (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
    }
}
function Get-RunningPath([string]$Name) {
    $p = Get-Safe { Get-CimInstance Win32_Process -Filter "Name='$Name'" | Where-Object ExecutablePath | Select-Object -First 1 }
    if ($p) { return $p.ExecutablePath }
    return $null
}
function Get-InstalledPath([string]$Exe, [string]$Pattern) {
    foreach ($root in 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*') {
        foreach ($e in @(Get-ItemProperty -Path $root -ErrorAction SilentlyContinue)) {
            $names = $e.PSObject.Properties.Name
            if (($names -contains 'DisplayName') -and ($names -contains 'InstallLocation') -and "$($e.DisplayName)" -match $Pattern -and $e.InstallLocation) {
                $c = Join-Path ($e.InstallLocation.Trim('"')) $Exe
                if (Test-Path -LiteralPath $c) { return $c }
            }
        }
    }
    return $null
}
function Test-Secret([string]$Name, [string]$Value) {
    # FFmpeg options carry stream keys in many spellings, so the whole value goes.
    return ($Name -match '(?i)phrase|pass|token|secret|user|login|(^|-)key$|api' -or $Value -match '(?i)://|key|pass|token|secret|playpath|streamid|auth|header|cookie')
}
function Save-CasparConfig([string]$Path) {
    # Keeps structure and engine settings. Drops comments, and any value that can hold a secret.
    $xml = New-Object Xml.XmlDocument
    $xml.Load($Path)
    # Before anything is masked, for this run only: it is never written down as it is.
    $t = $xml.SelectSingleNode('/configuration/paths/template-path'); $script:templatePath = if ($t) { $t.InnerText } else { '' }
    foreach ($c in @($xml.SelectNodes('//comment()'))) { [void]$c.ParentNode.RemoveChild($c) }
    foreach ($n in @($xml.SelectNodes('//*[not(*)] | //@*'))) {
        $isAttr = $n -is [Xml.XmlAttribute]
        $value = if ($isAttr) { $n.Value } else { $n.InnerText }
        if (-not $value) { continue }
        $new = Hide-Personal $value
        if (Test-Secret $n.Name $value) { $new = '***' }
        if ($new -cne $value) { if ($isAttr) { $n.Value = $new } else { $n.InnerText = $new } }
    }
    $sw = New-Object IO.StringWriter
    $ws = New-Object Xml.XmlWriterSettings; $ws.Indent = $true; $ws.OmitXmlDeclaration = $true
    $w = [Xml.XmlWriter]::Create($sw, $ws); $xml.Save($w); $w.Close()
    Save-Text 'casparcg.config.txt' $sw.ToString()
    return $xml
}

# Two settings of the CG Studio decide what the age badge says and whether it shows at all.
function Get-RatingLook([string]$Where, $Preset) {
    # Nothing to read is an answer of its own: it must never look like "all is well".
    if ($null -eq $Preset -or $Preset -isnot [Management.Automation.PSCustomObject]) { return [ordered]@{ where = $Where; read = $false; displayMode = ''; customText = ''; risk = $false } }
    $names = @($Preset.PSObject.Properties | ForEach-Object { $_.Name })
    $mode = if ($names -contains 'displayMode') { [string]$Preset.displayMode } else { '' }
    $text = if ($names -contains 'customText') { ([string]$Preset.customText).Trim() } else { '' }
    [ordered]@{ where = $Where; read = $true; displayMode = (Hide-Personal $mode); customText = (Hide-Personal $text); risk = [bool](($mode -and $mode -ne 'combo') -or $text) }
}
function Get-BakedPreset([string]$Html) {
    # Written into the template when it is deployed: one JSON value on one statement.
    $m = [regex]::Match($Html, '(?s)let BAKED_DEFAULT_PRESET = (\{.*?\});\s*(?://[^\n]*\s*)*const MASTER_STANDARD_PRESETS')
    if ($m.Success) { return ($m.Groups[1].Value | ConvertFrom-Json) }
}
function Get-ShownPath([string]$Path) { if (Test-Secret 'template-path' $Path) { '(κρυφή διαδρομή)' } else { Hide-Personal $Path } }
function Get-TemplateFiles([string]$EngineDir, [string]$TemplatePath) {
    if (-not $EngineDir) { return }
    $files = foreach ($f in $TemplatePath, 'template', 'templates') {
        if (-not $f -or -not $f.Trim()) { continue }
        # One folder with a strange name must not cost the others.
        $file = try { [IO.Path]::GetFullPath([IO.Path]::Combine($EngineDir, $f.Trim(), 'playout\advisory.html')) } catch { '' }
        # The folder the engine really uses: a leftover in a default folder must not speak for it.
        if ($f -eq $TemplatePath -and -not ($file -and [IO.File]::Exists($file))) { Add-Note 'ΠΡΟΣΟΧΗ: το advisory.html του φακέλου templates που ορίζει το casparcg.config δεν βρέθηκε ή δεν διαβάζεται. Ό,τι γράφεται για άλλο template δεν αφορά τον αέρα.' }
        if ($file) { $file }
    }
    $files | Select-Object -Unique | Where-Object { [IO.File]::Exists($_) }
}
function Invoke-RatingLook {
    $found = @()
    # What Aether sends with every row. Read from its storage as it lies on the disk; only these two values are kept.
    $stored = $null
    try {
        $id = Split-Path -Leaf (Split-Path -Parent $RuntimeConfig)
        . (Join-Path $PSScriptRoot 'webview-storage.ps1')
        $items = [Aether.WebViewStorage]::Read((Join-Path $env:LOCALAPPDATA "$id\EBWebView\Default\Local Storage\leveldb"), 'http://tauri.localhost')
        $stored = ($items['settings'] | ConvertFrom-Json).cgAdvisoryConfig
    } catch { }
    $items = $null
    $found += Get-RatingLook 'ρυθμίσεις του Aether' $stored
    if (-not $found[0].read) { Add-Note 'Οι ρυθμίσεις γραφικών του Aether δεν διαβάστηκαν. Αν είναι ανοιχτός, κλείσε τον και ξανατρέξε με -Phases facts.' }
    $file = Get-Safe { Join-Path (Split-Path -Parent $RuntimeConfig) 'advisory_default_preset.json' }
    if ($file -and (Test-Path -LiteralPath $file)) { $found += Get-RatingLook 'αποθηκευμένο preset' (Get-Safe { Get-Content -LiteralPath $file -Raw -Encoding UTF8 | ConvertFrom-Json }) }
    $templates = @(Get-TemplateFiles $script:engineDir $script:templatePath)
    foreach ($t in $templates) { $found += Get-RatingLook "template $(Get-ShownPath $t)" (Get-Safe { Get-BakedPreset ([IO.File]::ReadAllText($t)) }) }
    if (-not $templates.Count) { Add-Note 'Δεν βρέθηκε το advisory.html στον φάκελο templates του CasparCG.' }
    $script:report['rating_look'] = @($found)
    foreach ($f in $found) {
        if (-not $f.read) { continue }
        if ($f.customText) { Add-Note "ΣΗΜΑ ΚΑΤΑΛΛΗΛΟΤΗΤΑΣ ($($f.where)): σταθερό κείμενο «$($f.customText)». Μπορεί να βγαίνει δίπλα σε κάθε σήμα, όποια ηλικία κι αν έχει η γραμμή." }
        if ($f.displayMode -and $f.displayMode -ne 'combo') { Add-Note "ΣΗΜΑ ΚΑΤΑΛΛΗΛΟΤΗΤΑΣ ($($f.where)): displayMode «$($f.displayMode)» αντί για «combo». Το σήμα ή το λογότυπο μπορεί να μη βγαίνει." }
    }
}

function Invoke-Facts {
    Write-Step 'Χαρακτηριστικά του PC και εκδόσεις'
    $os = Get-CimInstance Win32_OperatingSystem
    $pc = [ordered]@{
        windows = "$($os.Caption) $($os.Version)"
        cpu = @(Get-CimInstance Win32_Processor | ForEach-Object { "$($_.Name.Trim()) ($($_.NumberOfCores) cores, $($_.NumberOfLogicalProcessors) threads, $($_.MaxClockSpeed) MHz)" })
        memory_gb = [Math]::Round($os.TotalVisibleMemorySize / 1MB, 1); memory_free_gb = [Math]::Round($os.FreePhysicalMemory / 1MB, 1)
        memory_modules = @(Get-Safe { Get-CimInstance Win32_PhysicalMemory | ForEach-Object { "$([Math]::Round($_.Capacity / 1GB)) GB @ $($_.Speed)" } })
        gpu = @(Get-CimInstance Win32_VideoController | ForEach-Object {
                [ordered]@{ name = $_.Name; driver = $_.DriverVersion; mode = "$($_.CurrentHorizontalResolution)x$($_.CurrentVerticalResolution)@$($_.CurrentRefreshRate)" } })
        gpu_memory_gb = @(Get-Safe {
                Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}\0*' -ErrorAction SilentlyContinue |
                    Where-Object { $_.PSObject.Properties.Name -contains 'HardwareInformation.qwMemorySize' } |
                    ForEach-Object { "$($_.DriverDesc): $([Math]::Round($_.'HardwareInformation.qwMemorySize' / 1GB, 1))" } })
        disks = @(Get-Safe { Get-PhysicalDisk | ForEach-Object { "$($_.FriendlyName) $($_.MediaType) $($_.BusType) $([Math]::Round($_.Size / 1GB)) GB" } })
        volumes = @(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3 OR DriveType=4' | ForEach-Object { "$($_.DeviceID) type $($_.DriveType) free $([Math]::Round($_.FreeSpace / 1GB)) of $([Math]::Round($_.Size / 1GB)) GB" })
        power_plan = Get-Safe { ((powercfg /getactivescheme) -join ' ') -replace '^.*\((.+)\).*$', '$1' }
        uptime_hours = [Math]::Round(((Get-Date) - $os.LastBootUpTime).TotalHours, 1)
        decklink = @(Get-Safe { Get-CimInstance Win32_PnPEntity -Filter "Name LIKE '%DeckLink%' OR Name LIKE '%Blackmagic%'" | ForEach-Object { $_.Name } | Sort-Object -Unique })
        decklink_driver = Get-Safe { (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*' -ErrorAction SilentlyContinue | Where-Object { ($_.PSObject.Properties.Name -contains 'DisplayName') -and $_.DisplayName -match 'Desktop Video|Blackmagic' } | ForEach-Object { "$($_.DisplayName) $($_.DisplayVersion)" }) -join '; ' }
        webview2 = Get-Safe { (Get-ItemProperty 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}').pv }
    }
    $script:report['pc'] = $pc

    $engineSet = Get-Setting 'casparcgExecutablePath'
    $enginePath = Get-RunningPath 'casparcg.exe'
    if (-not $enginePath) { $enginePath = $engineSet }
    if ($enginePath -and (Test-Path -LiteralPath $enginePath -PathType Container)) { $enginePath = Join-Path $enginePath 'casparcg.exe' }
    $aetherPath = Get-RunningPath $AetherExe; if (-not $aetherPath) { $aetherPath = Get-InstalledPath $AetherExe '^(Aether|PlayOut)' }
    $transPath = Get-RunningPath $transcoderExe; if (-not $transPath) { $transPath = Get-InstalledPath $transcoderExe 'Transcode' }
    $versions = [ordered]@{ aether = Get-ExeFacts $aetherPath; transcoder = Get-ExeFacts $transPath; casparcg = Get-ExeFacts $enginePath }

    $url = $TranscoderUrl; if (-not $url) { $url = Get-Setting 'ingestorApiBaseUrl' }; if (-not $url) { $url = 'http://127.0.0.1:4353' }
    $health = Get-Safe { Invoke-RestMethod -Uri ($url.TrimEnd('/') + '/api/health') -TimeoutSec 3 }
    $versions['transcoder_service'] = if ($health) { [ordered]@{ version = $health.version; toolchain_ready = $health.toolchain_ready; same_pc = ($url -match '127\.0\.0\.1|localhost') } } else { $null }
    if (-not $health) { Add-Note 'Ο transcoder δεν απάντησε στο /api/health.' }

    $v = Invoke-Amcp 'VERSION'
    if ($v) {
        $q = Invoke-Amcp "QUEUE $Channel-$VideoLayer INFO"
        $info = Invoke-Amcp 'INFO'
        $versions['engine'] = [ordered]@{ version = ($v.Lines -join ' '); our_fork = [bool]($q -and $q.Code -eq 201); channels = @(if ($info) { $info.Lines }) }
        if (-not ($q -and $q.Code -eq 201)) { Add-Note 'Το CasparCG δεν είναι το δικό μας fork. Λείπουν τα χαμένα καρέ και η απόκριση Take.' }
    } else { $versions['engine'] = $null; Add-Note "Το CasparCG δεν απάντησε στη θύρα $AmcpPort." }
    $script:report['versions'] = $versions

    $cfg = $CasparConfig
    if (-not $cfg -and $enginePath) {
        $file = Get-Setting 'casparcgConfigFilename'; if (-not $file) { $file = 'casparcg.config' }
        $cfg = if ([IO.Path]::IsPathRooted($file)) { $file } else { Join-Path (Split-Path -Parent $enginePath) $file }
    }
    $script:configXml = $null; $script:engineDir = $null; $script:templatePath = ''
    if ($cfg -and (Test-Path -LiteralPath $cfg)) {
        $script:engineDir = Split-Path -Parent $cfg
        try { $script:configXml = Save-CasparConfig $cfg } catch { Add-Note "Το casparcg.config δεν διαβάστηκε: $($_.Exception.Message)" }
    } else { Add-Note 'Δεν βρέθηκε casparcg.config. Ξανατρέξε με -CasparConfig <διαδρομή>.' }
    # Whatever is wrong with these files, the measuring goes on.
    try { Invoke-RatingLook } catch { Add-Note 'Οι ρυθμίσεις του σήματος καταλληλότητας δεν διαβάστηκαν.' }
}

function Invoke-Startup {
    if (Get-Process -Name ([IO.Path]::GetFileNameWithoutExtension($AetherExe)) -ErrorAction SilentlyContinue) {
        if (-not (Read-Go 'ΕΚΚΙΝΗΣΗ. Κλείσε τον Aether κανονικά. ΜΗΝ τον ξανανοίξεις ακόμα.')) { return }
    }
    $name = [IO.Path]::GetFileNameWithoutExtension($AetherExe)
    $limit = (Get-Date).AddMinutes(2)
    while (Get-Process -Name $name -ErrorAction SilentlyContinue) {
        if ((Get-Date) -gt $limit) { Add-Note 'Ο Aether δεν έκλεισε. Η εκκίνηση δεν μετρήθηκε.'; return }
        Start-Sleep -Milliseconds 300
    }
    Write-Host '   Τώρα άνοιξε τον Aether, όπως πάντα.' -ForegroundColor Green
    $limit = (Get-Date).AddMinutes(3); $proc = $null
    while (-not $proc) {
        if ((Get-Date) -gt $limit) { Add-Note 'Ο Aether δεν άνοιξε. Η εκκίνηση δεν μετρήθηκε.'; return }
        $proc = Get-Process -Name $name -ErrorAction SilentlyContinue | Select-Object -First 1
        if (-not $proc) { Start-Sleep -Milliseconds 50 }
    }
    $started = $proc.StartTime; $window = $null; $engine = $null; $limit = $started.AddSeconds(90)
    while ((Get-Date) -lt $limit -and (-not $window -or -not $engine)) {
        if (-not $window) { $proc.Refresh(); if ($proc.HasExited) { Add-Note 'Ο Aether έκλεισε μόνος του κατά την εκκίνηση.'; return }
            if ($proc.MainWindowHandle -ne [IntPtr]::Zero) { $window = ((Get-Date) - $started).TotalSeconds } }
        if (-not $engine) {
            $c = Get-NetTCPConnection -RemotePort $AmcpPort -State Established -ErrorAction SilentlyContinue | Where-Object OwningProcess -eq $proc.Id
            if ($c) { $engine = ((Get-Date) - $started).TotalSeconds }
        }
        Start-Sleep -Milliseconds 30
    }
    $script:report['startup'] = [ordered]@{
        window_s = $(if ($window) { [Math]::Round($window, 2) }); engine_connected_s = $(if ($engine) { [Math]::Round($engine, 2) })
    }
}

function Get-EngineLogFile {
    if (-not $script:engineDir) { return $null }
    $path = 'log/'
    if ($script:configXml) { $n = $script:configXml.SelectSingleNode('/configuration/paths/log-path'); if ($n -and $n.InnerText -and $n.InnerText -notmatch '\*\*\*') { $path = $n.InnerText } }
    $dir = if ([IO.Path]::IsPathRooted($path)) { $path } else { Join-Path $script:engineDir $path }
    return (Get-Safe { Get-ChildItem -LiteralPath $dir -Filter '*.log' | Sort-Object LastWriteTime -Descending | Select-Object -First 1 -ExpandProperty FullName })
}
function Get-LogTail([string]$Path, [int64]$From) {
    $fs = New-Object IO.FileStream($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, ([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete))
    try { [void]$fs.Seek($From, [IO.SeekOrigin]::Begin); return (New-Object IO.StreamReader($fs, [Text.Encoding]::UTF8)).ReadToEnd() } finally { $fs.Dispose() }
}
# When the engine received the command that took this row: the last one that names exactly this
# tag before it went on air. A row that was already waiting has older QUEUE lines with its tag.
function Get-TakeMoment([string[]]$Lines, [string]$Tag, [double]$OnAirMs) {
    $epoch = New-Object DateTime 1970, 1, 1, 0, 0, 0, ([DateTimeKind]::Utc)
    $command = " (PLAY|LOAD|LOADBG) $Channel-$VideoLayer .*\bTAG ""?$([regex]::Escape($Tag))""?(\s|\\r|$)"
    $moment = $null
    foreach ($line in $Lines) {
        if ($line -notmatch 'Received message' -or $line -notmatch $command) { continue }
        if ($line -notmatch '\[(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3})\]') { continue }
        $at = ([DateTime]::ParseExact($Matches[1], 'yyyy-MM-dd HH:mm:ss.fff', $invariant).ToUniversalTime() - $epoch).TotalMilliseconds
        if ($at -le $OnAirMs + 1) { $moment = $at }
    }
    return $moment
}
function Invoke-Take {
    $first = Get-Events
    if (-not $first) { Add-Note 'Η απόκριση Take θέλει το δικό μας fork ανοιχτό.'; return }
    $log = Get-EngineLogFile
    if (-not $log) { Add-Note 'Δεν βρέθηκε το log του CasparCG. Η απόκριση Take δεν μετρήθηκε.'; return }
    $from = (Get-Item -LiteralPath $log).Length; $since = [int64]$first.last
    if (-not (Read-Go "TAKE. Μετά το Enter κάνε $TakeCount Take, ένα κάθε 5 δευτερόλεπτα περίπου, σε διαφορετικά clip.")) { return }
    $takes = @(); $limit = (Get-Date).AddMinutes(3)
    while ($takes.Count -lt $TakeCount -and (Get-Date) -lt $limit) {
        Start-Sleep -Milliseconds 400
        $e = Get-Events $since
        if (-not $e) { continue }
        foreach ($x in @($e.events)) {
            $since = [Math]::Max($since, [int64]$x.seq)
            if ($x.kind -eq 'onair' -and $x.reason -eq 'take') { $takes += $x; Write-Host "   Take $($takes.Count) / $TakeCount" }
        }
    }
    if (-not $takes.Count) { Add-Note 'Δεν έγινε κανένα Take.'; return }
    Start-Sleep -Milliseconds 500
    $lines = (Get-LogTail $log $from) -split "`n"
    $ms = @()
    foreach ($t in $takes) {
        $at = Get-TakeMoment $lines ([string]$t.tag) ([double]$t.time)
        if ($null -ne $at) { $ms += [double]$t.time - $at }
    }
    $script:report['take'] = [ordered]@{ takes = $takes.Count; measured = $ms.Count; command_to_air_ms = Get-Stat ([double[]]$ms); each_ms = @($ms | ForEach-Object { [Math]::Round($_) }) }
    if ($ms.Count -lt $takes.Count) { Add-Note "Από τα $($takes.Count) Take μετρήθηκαν τα $($ms.Count)." }
}

function Invoke-Load([string]$Label, [int]$Seconds, [string]$Prompt) {
    if (-not (Read-Go $Prompt)) { return }
    Write-Step "Μέτρηση $Label, $([Math]::Round($Seconds / 60, 1)) λεπτά. Μην αγγίζεις κάτι άλλο στο PC."
    $since = Get-Events; $log = Get-EngineLogFile; $from = 0; if ($log) { $from = (Get-Item -LiteralPath $log).Length }
    $r = Measure-Window $Label $Seconds
    if ($since) {
        $e = Get-Events ([int64]$since.last)
        if ($e) { $r['engine_events'] = [ordered]@{ cuts = @($e.events | Where-Object kind -eq 'onair').Count; stalled = @($e.events | Where-Object kind -eq 'stalled').Count; actionfailed = @($e.events | Where-Object kind -eq 'actionfailed').Count } }
    }
    if ($log) {
        $tail = Get-Safe { Get-LogTail $log $from } ''
        $r['engine_log'] = [ordered]@{ warnings = [regex]::Matches($tail, '\] \[warning\]').Count; errors = [regex]::Matches($tail, '\] \[(error|fatal)\]').Count }
    }
    $script:report[$Label] = $r
}

function Write-Report {
    Save-Text 'report.json' ($report | ConvertTo-Json -Depth 8)
    $t = New-Object Collections.ArrayList
    $add = { param($x) [void]$t.Add($x) }
    & $add "ΜΕΤΡΗΣΗ AETHER  $($report.takenAt)"; & $add ''
    if ($report.Contains('pc')) {
        & $add "Επεξεργαστής   $($report.pc.cpu -join '; ')"
        & $add "Μνήμη          $($report.pc.memory_gb) GB"
        & $add "Κάρτα γραφικών $(@($report.pc.gpu | ForEach-Object { $_.name }) -join '; ')"
        & $add "DeckLink       $($report.pc.decklink -join '; ')"
        foreach ($k in 'aether', 'transcoder', 'casparcg') { $v = if ($report.Contains('versions')) { $report.versions[$k] }; & $add ('{0,-14} {1}' -f $k, $(if ($v) { $v.version } else { 'δεν βρέθηκε' })) }
        & $add ''
    }
    if ($report.Contains('rating_look')) {
        foreach ($f in $report.rating_look) {
            if (-not $f.read) { & $add "Σήμα, $($f.where): ΔΕΝ ΔΙΑΒΑΣΤΗΚΕ"; continue }
            & $add "Σήμα, $($f.where): displayMode $(if ($f.displayMode) { "«$($f.displayMode)»" } else { 'δεν ορίζεται' }), σταθερό κείμενο $(if ($f.customText) { "«$($f.customText)»" } else { 'κενό' })  $(if ($f.risk) { '<-- ΠΡΟΣΟΧΗ' } else { 'εντάξει' })"
        }
        & $add ''
    }
    if ($report.Contains('startup')) { & $add "Εκκίνηση: παράθυρο σε $($report.startup.window_s) δευτ., σύνδεση με CasparCG σε $($report.startup.engine_connected_s) δευτ."; & $add '' }
    if ($report.Contains('take')) { $m = $report.take.command_to_air_ms; if ($m) { & $add "Take, από την εντολή ως τον αέρα: μέσος $($m.avg) ms, χειρότερο $($m.max) ms"; & $add '' } }
    foreach ($label in 'idle', 'onair', 'long') {
        if (-not $report.Contains($label)) { continue }
        $r = $report[$label]
        & $add "[$label] $($r.seconds) δευτ."
        & $add ('  {0,-12} {1,10} {2,10} {3,10} {4,12} {5,10}' -f '', 'CPU μέσο%', 'CPU p95%', 'CPU max%', 'Μνήμη MB', 'GPU 3D%')
        & $add ('  {0,-12} {1,10} {2,10} {3,10}' -f 'όλο το PC', $r.cpu_total.avg, $r.cpu_total.p95, $r.cpu_total.max)
        foreach ($g in 'aether', 'casparcg', 'transcoder', 'script') {
            $c = $r["cpu_$g"]
            $mb = if ($g -ne 'script') { $r["mbprivate_$g"].max } else { '' }; $g3 = if ($g -ne 'script') { $r["gpu3d_$g"].avg } else { '' }
            & $add ('  {0,-12} {1,10} {2,10} {3,10} {4,12} {5,10}' -f $g, $c.avg, $c.p95, $c.max, $mb, $g3)
        }
        if ($r.Contains('channel_ticks')) { & $add "  Καρέ καναλιού: $($r.channel_ticks.per_second) ανά δευτ. (κανονικά $($r.channel_ticks.nominal)), χαμένα $($r.channel_ticks.missed)" }
        & $add ''
    }
    foreach ($n in $report.notes) { & $add "Σημείωση: $n" }
    $text = ($t -join "`r`n") + "`r`n"
    Save-Text 'report.txt' $text
    Write-Host ''; Write-Host $text
}

$script:configXml = $null; $script:engineDir = $null
try {
    Invoke-Facts
    if ($Phases -contains 'startup') { Invoke-Startup }
    if ($Phases -contains 'idle') { Invoke-Load 'idle' $IdleSeconds 'ΗΡΕΜΙΑ. Άφησε ανοιχτά Aether και CasparCG χωρίς να παίζει τίποτα.' }
    if ($Phases -contains 'onair') { Invoke-Load 'onair' $OnAirSeconds 'ΑΕΡΑΣ. Βάλε να παίζει μια κανονική λίστα, με σήμα και λογότυπο, που κρατά όση ώρα μετράμε.' }
    if ($Phases -contains 'take') { Invoke-Take }
    if ($Phases -contains 'long') { Invoke-Load 'long' ($LongMinutes * 60) "ΜΕΓΑΛΗ ΜΕΤΡΗΣΗ, $LongMinutes λεπτά. Άφησε τη λίστα να παίζει." }
} finally {
    # Whatever was measured before a failure or Ctrl+C is still worth keeping.
    Close-Amcp
    Write-Report
}
Write-Host "Έτοιμο. Τα αρχεία είναι εδώ: $OutDir" -ForegroundColor Green
