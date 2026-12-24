#requires -Version 5.1
<#
.SYNOPSIS
  Puts back a copy made by suite-backup.ps1.
.DESCRIPTION
  Checks every file of the copy first, then moves the present data aside as
  *.before-restore-<time> and writes the old data in its place. Nothing is deleted. If a step
  fails, everything goes back as it was. API keys and tokens already on this PC are kept.
  Close Aether and CasparCG, and stop the transcoder, before you run it.
.EXAMPLE
  .\suite-restore.ps1 -Backup C:\AetherBaseline\baseline-2026-12\data\suite-20261224-230000 -Plan
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Backup,
    [ValidateSet('aether', 'caspar', 'transcoder')][string[]]$Only = @('aether', 'caspar', 'transcoder'),
    # Shows what would happen and changes nothing.
    [switch]$Plan,
    [string]$AetherProfile = '',
    [string]$AetherRoaming, [string]$AetherLocal,
    [string]$CasparConfig, [string]$TranscoderData
)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\suite-common.ps1"

$Backup = (Resolve-Path -LiteralPath $Backup).Path.TrimEnd('\')
$manifest = Read-Utf8 (Join-Path $Backup 'manifest.json') | ConvertFrom-Json
if ($manifest.schema -ne 1) { throw "Unknown backup format: $($manifest.schema)" }
foreach ($f in $manifest.files) {
    $p = Join-Path $Backup $f.path
    if (-not (Test-Path -LiteralPath $p)) { throw "The copy is damaged, missing: $($f.path)" }
    if ((Get-FileHash -LiteralPath $p -Algorithm SHA256).Hash -ne $f.sha256) { throw "The copy is damaged, changed: $($f.path)" }
}
Write-Host "Copy of $($manifest.takenAt), $(@($manifest.files).Count) files, all intact."

$paths = Resolve-SuitePaths
# Where Aether's present settings name no engine, the copy knows where it was.
if (-not $paths.casparConfig) { $paths.casparConfig = $manifest.sources.casparConfig }
$has = @{
    aether = (Test-Path -LiteralPath (Join-Path $Backup 'aether\localstorage.json'))
    caspar = (Test-Path -LiteralPath (Join-Path $Backup 'caspar\casparcg.config'))
    transcoder = (Test-Path -LiteralPath (Join-Path $Backup 'transcoder\data'))
}
$do = @($Only | Where-Object { $has[$_] })
foreach ($o in $Only) { if (-not $has[$o]) { Write-Warning "The copy has nothing for '$o'." } }
if ($do -contains 'caspar') {
    # Where the restored config will look for them, not where the present one does.
    $paths.casparTemplates = Get-TemplatesFolder (Read-Utf8 (Join-Path $Backup 'caspar\casparcg.config')) (Split-Path -Parent $paths.casparConfig)
}
if (($do -contains 'transcoder') -and -not $TranscoderData) {
    # The folder the copy came from wins: a portable build that is stopped cannot be found otherwise.
    $found = @($manifest.sources.transcoderData, $paths.transcoderData | Where-Object { $_ -and (Test-Path -LiteralPath (Join-Path $_ 'media_assets.db')) })
    if (-not $found.Count) { throw "The transcoder's data was not found in $($manifest.sources.transcoderData) or $($paths.transcoderData). Use -TranscoderData <folder>, or -Only aether,caspar." }
    $paths.transcoderData = $found[0]
}
if ($do -contains 'aether') { Write-Host "  aether      -> $($paths.aetherRoaming) and $($paths.webStorage)" }
if ($do -contains 'caspar') { Write-Host "  caspar      -> $($paths.casparConfig) and $($paths.casparTemplates)" }
if ($do -contains 'transcoder') { Write-Host "  transcoder  -> $($paths.transcoderData) and sidecars in $($manifest.sources.mediaTarget)" }
if ($Plan) { Write-Host 'Plan only, nothing was changed.'; return }

if ($do -contains 'aether') { Assert-AetherClosed }
if ($do -contains 'caspar') {
    $exeDir = Split-Path -Parent $paths.casparConfig
    if (Get-Process -Name casparcg -ErrorAction SilentlyContinue | Where-Object { -not $_.Path -or (Split-Path -Parent $_.Path) -eq $exeDir }) { throw 'Close CasparCG first.' }
}
if (($do -contains 'transcoder') -and (Test-TranscoderRunning $paths.transcoderData)) { throw 'Stop the transcoder first (service "PlayoutTranscode").' }

$suffix = '.before-restore-' + (Get-Date -Format 'yyyyMMdd-HHmmss')
$undo = New-Object Collections.Stack
$aside = New-Object Collections.ArrayList
function Move-Aside([string]$Path) {
    if (Test-Path -LiteralPath $Path) {
        Move-Item -LiteralPath $Path -Destination "$Path$suffix"
        [void]$aside.Add("$Path$suffix")
    }
    $undo.Push($Path)
}

try {
    if ($do -contains 'aether') {
        # Keys that are on the PC now, still escaped as they were in the JSON.
        $keep = @{}; foreach ($k in $SecretJsonKeys) { $keep[$k] = '' }
        $texts = @()
        $rc = Join-Path $paths.aetherRoaming 'runtime_config.json'
        if (Test-Path -LiteralPath $rc) { $texts += Read-Utf8 $rc }
        if (Test-Path -LiteralPath (Join-Path $paths.webStorage 'CURRENT')) {
            try { $now = [Aether.WebViewStorage]::Read($paths.webStorage, $AetherOrigin); if ($now.ContainsKey('settings')) { $texts += $now['settings'] } }
            catch { Write-Warning "The present settings could not be read, so their keys may need typing again: $($_.Exception.Message)" }
        }
        foreach ($t in $texts) { foreach ($k in $SecretJsonKeys) { $v = Get-JsonString $t $k; if ($v) { $keep[$k] = $v } } }
        function Restore-Secrets([string]$Json) { foreach ($k in $SecretJsonKeys) { if ($keep[$k]) { $Json = Set-JsonString $Json $k $keep[$k] } }; return $Json }

        Move-Aside $paths.aetherRoaming
        Copy-Tree (Join-Path $Backup 'aether\roaming') $paths.aetherRoaming -ExcludeNames 'runtime_config.json'
        $src = Join-Path $Backup 'aether\roaming\runtime_config.json'
        if (Test-Path -LiteralPath $src) { Write-Utf8 $rc (Restore-Secrets (Read-Utf8 $src)) }

        # The whole WebView folder goes aside: a newer Aether or WebView2 may have changed the rest of it.
        Move-Aside (Join-Path $paths.aetherLocal 'EBWebView')
        $json = Read-JsonTexts (Read-Utf8 (Join-Path $Backup 'aether\localstorage.json'))
        $items = New-Object 'Collections.Generic.Dictionary[string,string]'
        foreach ($k in $json.Keys) { $items[$k] = Restore-Secrets $json[$k] }
        [Aether.WebViewStorage]::Write($paths.webStorage, $AetherOrigin, $items)
        $check = [Aether.WebViewStorage]::Read($paths.webStorage, $AetherOrigin)
        foreach ($k in $items.Keys) { if ($check[$k] -cne $items[$k]) { throw "Aether's '$k' did not come back intact." } }
        foreach ($k in $SecretJsonKeys) { if (-not $keep[$k] -and (@($manifest.removedSecrets) -match "^$k ").Count) { Write-Warning "Type this key again in Aether's Settings: $k" } }
    }
    if ($do -contains 'caspar') {
        Move-Aside $paths.casparConfig
        Copy-One (Join-Path $Backup 'caspar\casparcg.config') $paths.casparConfig
        $src = Join-Path $Backup 'caspar\template'
        if (Test-Path -LiteralPath $src) { Move-Aside $paths.casparTemplates; Copy-Tree $src $paths.casparTemplates }
    }
    if ($do -contains 'transcoder') {
        $data = $paths.transcoderData; $src = Join-Path $Backup 'transcoder\data'
        $toml = Join-Path $data 'config.toml'; $token = ''
        if (Test-Path -LiteralPath $toml) { $token = [regex]::Match((Read-Utf8 $toml), $TomlTokenPattern).Value -replace '^\s*api_token\s*=\s*', '' }
        # File by file: logs, daily snapshots and the downloaded tools in this folder stay.
        foreach ($n in 'media_assets.db', 'media_assets.db-wal', 'media_assets.db-shm', 'config.toml', 'toolchain-hashes.json') {
            $from = Join-Path $src $n
            if ($n -notlike 'media_assets.db*' -and -not (Test-Path -LiteralPath $from)) { continue }
            Move-Aside (Join-Path $data $n)
            if (Test-Path -LiteralPath $from) { Copy-One $from (Join-Path $data $n) }
        }
        if (Test-Path -LiteralPath $toml) {
            $text = Read-Utf8 $toml
            if ($token -and $token -notmatch '^(""|'''')$') { Write-Utf8 $toml ([regex]::Replace($text, $TomlTokenPattern, { param($m) $m.Groups[1].Value + $token }.GetNewClosure())) }
            elseif ((@($manifest.removedSecrets) -match '^api_token ').Count) { Write-Warning 'Set api_token in config.toml again (PlayoutTranscode gen-token), and the same one in Aether.' }
        }
        $src = Join-Path $Backup 'transcoder\target'; $media = $manifest.sources.mediaTarget
        if ((Test-Path -LiteralPath $src) -and $media) {
            # Sidecars of files that arrived after the copy stay where they are.
            foreach ($f in Get-ChildItem -LiteralPath $src -Recurse -File -Force) {
                $to = Join-Path $media $f.FullName.Substring($src.Length + 1)
                if ((Test-Path -LiteralPath $to) -and (Get-FileHash -LiteralPath $to).Hash -eq (Get-FileHash -LiteralPath $f.FullName).Hash) { continue }
                Move-Aside $to; Copy-One $f.FullName $to
            }
        }
    }
} catch {
    Write-Host "FAILED: $($_.Exception.Message)" -ForegroundColor Red
    Write-Host 'Putting everything back as it was...' -ForegroundColor Yellow
    $stuck = @()
    while ($undo.Count) {
        $p = $undo.Pop()
        # One file that cannot move must not leave the rest behind. An antivirus lets go after a moment.
        for ($try = 1; $try -le 5; $try++) {
            try {
                if ((Test-Path -LiteralPath $p) -and -not (Test-Path -LiteralPath "$p.failed$suffix")) { Move-Item -LiteralPath $p -Destination "$p.failed$suffix" }
                if (Test-Path -LiteralPath "$p$suffix") { Move-Item -LiteralPath "$p$suffix" -Destination $p }
                break
            } catch {
                if ($try -eq 5) { $stuck += $p } else { Start-Sleep -Milliseconds 400 }
            }
        }
    }
    if ($stuck.Count) {
        Write-Host 'These could NOT be put back. Close the program that uses them and rename them by hand:' -ForegroundColor Red
        foreach ($p in $stuck) { Write-Host "  $p$suffix  ->  $p" -ForegroundColor Red }
    } else { Write-Host 'Everything is as it was before.' -ForegroundColor Yellow }
    throw
}
Write-Host ''
Write-Host "Restored: $($do -join ', ')." -ForegroundColor Green
Write-Host 'The data from before is kept here (it still holds your keys):'
foreach ($a in $aside) { Write-Host "  $a" }
