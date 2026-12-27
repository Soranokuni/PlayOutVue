#requires -Version 5.1
<#
.SYNOPSIS
  Copies everything the suite needs to run as it does now: settings, rundowns, databases,
  sidecars, casparcg.config and templates. Not the video files.
.DESCRIPTION
  API keys and tokens never enter the copy, also not the ones Aether 4 keeps in Windows Credential
  Manager. suite-restore.ps1 keeps the ones already on the PC.
  Run it in PowerShell as administrator, as the same Windows user who opens Aether: the data folder of
  the transcoder is closed to ordinary users, and the settings of Aether belong to that user.
  Close Aether first. The transcoder may keep running: its database is then copied through its
  own backup call. Reads only, apart from the new folder in -Destination.
  The copy holds station data: keep it on the PC or the station's disks, never in a repository.
.EXAMPLE
  .\suite-backup.ps1 -Destination C:\AetherBaseline\baseline-2026-12\data
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Destination,
    # AETHER_PROFILE of a test instance; empty for the real one.
    [string]$AetherProfile = '',
    [string]$AetherRoaming, [string]$AetherLocal,
    [string]$CasparConfig, [string]$TranscoderData,
    [switch]$SkipTranscoder, [switch]$SkipCaspar
)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\suite-common.ps1"

$paths = Resolve-SuitePaths
Assert-AetherClosed
if (-not $SkipTranscoder) { Assert-TranscoderReadable $paths.transcoderData }
$target = Join-Path $Destination ('suite-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
if (Test-Path -LiteralPath $target) { throw "Already exists: $target" }
New-Item -ItemType Directory -Path $target | Out-Null
$target = (Resolve-Path -LiteralPath $target).Path
$removed = New-Object Collections.ArrayList
$warnings = New-Object Collections.ArrayList
function Add-Warning([string]$Text) { [void]$warnings.Add($Text); Write-Warning $Text }

try {
    # --- Aether -----------------------------------------------------------------------------
    if (-not (Test-Path -LiteralPath $paths.aetherRoaming)) { throw "Aether's data folder was not found: $($paths.aetherRoaming)" }
    $out = Join-Path $target 'aether\roaming'
    # With the graphics bank (graphics\bank.db, its journal and its pictures): nothing writes to it now.
    Copy-Tree $paths.aetherRoaming $out -ExcludeNames 'runtime_config.json' -ExcludePatterns 'runtime_config.json.*', '*.log', '*.log.*', '*.bak*' -ExcludeDirs 'crash-reports'
    $rc = Join-Path $paths.aetherRoaming 'runtime_config.json'
    if (Test-Path -LiteralPath $rc) { Write-Utf8 (Join-Path $out 'runtime_config.json') (Hide-JsonSecrets (Read-Utf8 $rc) 'runtime_config.json' $removed) }

    if (-not (Test-Path -LiteralPath (Join-Path $paths.webStorage 'CURRENT'))) { throw "Aether's rundown and settings were not found in $($paths.webStorage)" }
    $items = [Aether.WebViewStorage]::Read($paths.webStorage, $AetherOrigin)
    if (-not $items.ContainsKey('settings')) { throw 'The WebView storage holds no Aether settings. Nothing was backed up.' }
    $lines = foreach ($k in $items.Keys) { '  {0}: {1}' -f (ConvertTo-JsonString $k), (ConvertTo-JsonString (Hide-JsonSecrets $items[$k] "localStorage '$k'" $removed)) }
    Write-Utf8 (Join-Path $target 'aether\localstorage.json') ("{`n" + ($lines -join ",`n") + "`n}`n")
    foreach ($k in $SecretJsonKeys) { if (Test-SavedKey $paths.aetherIdentifier $k) { [void]$removed.Add("$k in Windows Credential Manager") } }

    # --- CasparCG ---------------------------------------------------------------------------
    if (-not $SkipCaspar) {
        if ($paths.casparConfig -and (Test-Path -LiteralPath $paths.casparConfig)) {
            Copy-One $paths.casparConfig (Join-Path $target 'caspar\casparcg.config')
            if ((Read-Utf8 $paths.casparConfig) -match '(?i)<(path|args)>[^<]*(rtmps?|srt)://') { Add-Warning 'casparcg.config streams to an address that may contain a key. Look at the copy before you move it off this PC.' }
            if ($paths.casparTemplates -and (Test-Path -LiteralPath $paths.casparTemplates)) { Copy-Tree $paths.casparTemplates (Join-Path $target 'caspar\template') }
            else { Add-Warning "Templates folder not found: $($paths.casparTemplates)" }
        } else { Add-Warning 'casparcg.config was not found and is NOT in the copy. Use -CasparConfig <path>.' }
    }

    # --- Transcoder -------------------------------------------------------------------------
    if (-not $SkipTranscoder) {
        if ($paths.transcoderData -and (Test-Path -LiteralPath (Join-Path $paths.transcoderData 'media_assets.db'))) {
            $data = $paths.transcoderData; $out = Join-Path $target 'transcoder\data'
            $toml = Join-Path $data 'config.toml'; $tomlText = ''
            if (Test-Path -LiteralPath $toml) {
                $tomlText = Read-Utf8 $toml
                Write-Utf8 (Join-Path $out 'config.toml') (Hide-TomlSecrets $tomlText $removed)
            }
            $extra = Join-Path $data 'toolchain-hashes.json'
            if (Test-Path -LiteralPath $extra) { Copy-One $extra (Join-Path $out 'toolchain-hashes.json') }

            $isRunning = Test-TranscoderRunning $data
            if (-not $isRunning -and -not $TranscoderData -and (Get-Process -Name PlayoutTranscode -ErrorAction SilentlyContinue)) {
                Add-Warning "The transcoder that runs now does not use $data. If this is not its data, run this again with -TranscoderData <folder>."
            }
            if ($isRunning) {
                # A running service writes to the file, so ask it for a consistent snapshot.
                $port = 4353; if ($tomlText -match '(?m)^\s*web_port\s*=\s*(\d+)') { $port = [int]$Matches[1] }
                $headers = @{}; $token = Get-TomlString $tomlText 'api_token'; if ($token) { $headers['X-Api-Token'] = $token }
                $started = (Get-Date).AddSeconds(-2)
                try { [void](Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$port/api/db/backup" -Headers $headers -TimeoutSec 120) }
                catch { throw "The transcoder is running but its backup call failed ($($_.Exception.Message)). Stop the service and run this again." }
                $snap = Get-ChildItem -LiteralPath (Join-Path $data 'backups') -Filter 'media_assets-*.db' | Sort-Object LastWriteTime -Descending | Select-Object -First 1
                if (-not $snap -or $snap.LastWriteTime -lt $started) { throw 'The transcoder answered, but no new snapshot appeared.' }
                Copy-One $snap.FullName (Join-Path $out 'media_assets.db')
            } else {
                foreach ($n in 'media_assets.db', 'media_assets.db-wal', 'media_assets.db-shm') {
                    $f = Join-Path $data $n; if (Test-Path -LiteralPath $f) { Copy-One $f (Join-Path $out $n) }
                }
            }
            $media = Get-TomlString $tomlText 'target_folder'
            if ($media -and (Test-Path -LiteralPath $media)) {
                $paths.mediaTarget = $media
                foreach ($rel in 'sidecars', '.playouttranscode-registry.json', '.playout_media_index.json', 'videos\.playout_media_index.json') {
                    $src = Join-Path $media $rel; $dst = Join-Path $target "transcoder\target\$rel"
                    if (Test-Path -LiteralPath $src -PathType Container) { Copy-Tree $src $dst -Include '*.json' }
                    elseif (Test-Path -LiteralPath $src) { Copy-One $src $dst }
                }
            } else { Add-Warning "The transcoder's media folder was not found, so its sidecars are NOT in the copy: $media" }
        } else { Add-Warning 'The transcoder data folder was not found and is NOT in the copy. Use -TranscoderData <folder>.' }
    }

    # --- Manifest ---------------------------------------------------------------------------
    $files = foreach ($f in Get-ChildItem -LiteralPath $target -Recurse -File -Force) {
        [ordered]@{ path = $f.FullName.Substring($target.Length + 1); bytes = $f.Length; sha256 = (Get-FileHash -LiteralPath $f.FullName -Algorithm SHA256).Hash.ToLowerInvariant() }
    }
    $manifest = [ordered]@{
        schema = 1; takenAt = (Get-Date).ToString('o'); sources = $paths; removedSecrets = @($removed); warnings = @($warnings); files = @($files)
    }
    Write-Utf8 (Join-Path $target 'manifest.json') ($manifest | ConvertTo-Json -Depth 6)
} catch {
    # Half a copy must not pass for a whole one.
    $bad = "$target.INCOMPLETE"; if (Test-Path -LiteralPath $target) { Move-Item -LiteralPath $target -Destination $bad }
    Write-Host "FAILED. What was copied is in $bad" -ForegroundColor Red
    throw
}
Write-Host ''
Write-Host "Backup complete: $target" -ForegroundColor Green
Write-Host "  $(@($files).Count) files, $([Math]::Round((@($files) | ForEach-Object { $_.bytes } | Measure-Object -Sum).Sum / 1MB, 1)) MB, $($items.Count) Aether settings groups"
foreach ($r in $removed) { Write-Host "  left out: $r" }
Write-Host '  Not included: video files, and personal presets saved inside CG Studio (they live in the browser it opens in).'
