#requires -Version 5.1
<#
.SYNOPSIS
  Puts back a copy made by suite-backup.ps1.
.DESCRIPTION
  Checks every file of the copy first, then moves the present data aside as
  *.before-restore-<time> and writes the old data in its place. Nothing is deleted. If a step
  fails, everything goes back as it was. API keys and tokens already on this PC are kept. When the
  copy is of Aether 3.x, it says which keys to type again there.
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
$presentEngine = $null; if ($paths.casparConfig) { $presentEngine = Split-Path -Parent $paths.casparConfig }
$has = @{
    aether = (Test-Path -LiteralPath (Join-Path $Backup 'aether\localstorage.json'))
    caspar = (Test-Path -LiteralPath (Join-Path $Backup 'caspar\casparcg.config'))
    transcoder = (Test-Path -LiteralPath (Join-Path $Backup 'transcoder\data'))
}
$do = @($Only | Where-Object { $has[$_] })
foreach ($o in $Only) { if (-not $has[$o]) { Write-Warning "The copy has nothing for '$o'." } }
if ($do -contains 'caspar') {
    # The restored Aether looks for the engine where the copy says, so its config goes there. On
    # its own the config goes where Aether looks now.
    if (-not $CasparConfig -and ($do -contains 'aether' -or -not $paths.casparConfig)) { $paths.casparConfig = $manifest.sources.casparConfig }
    if (-not [IO.File]::Exists([IO.Path]::Combine((Split-Path -Parent $paths.casparConfig), 'casparcg.exe'))) { Write-Warning "CasparCG itself is not in $(Split-Path -Parent $paths.casparConfig). Its programs are not in the copy: put them back there too." }
    # Templates go where the restored config will look for them, not where the present one does.
    $paths.casparTemplates = Get-TemplatesFolder (Read-Utf8 (Join-Path $Backup 'caspar\casparcg.config')) (Split-Path -Parent $paths.casparConfig)
}
if (($do -contains 'transcoder') -and -not $TranscoderData) {
    # A portable build that is stopped can only be found through the copy.
    foreach ($folder in $manifest.sources.transcoderData, $paths.transcoderData) { Assert-TranscoderReadable $folder }
    $found = @(@($manifest.sources.transcoderData, $paths.transcoderData) | Where-Object { Test-HasDatabase $_ } | Select-Object -Unique)
    if ($found.Count -eq 1) { $paths.transcoderData = $found[0] }
    else {
        $why = if ($found.Count) { "Two folders hold a transcoder database: $($found -join ' and ')." } else { "The transcoder's data was not found in $($manifest.sources.transcoderData) or $($paths.transcoderData)." }
        $why += ' Say which one with -TranscoderData <folder>, or leave it out with -Only aether,caspar.'
        if (-not $Plan) { throw $why }
        Write-Warning $why; $paths.transcoderData = '???'
    }
}
if ($do -contains 'aether') { Write-Host "  aether      -> $($paths.aetherRoaming) and $($paths.webStorage)" }
if ($do -contains 'caspar') { Write-Host "  caspar      -> $($paths.casparConfig) and $($paths.casparTemplates)" }
if ($do -contains 'transcoder') { Write-Host "  transcoder  -> $($paths.transcoderData) and sidecars in $($manifest.sources.mediaTarget)" }
if ($Plan) { Write-Host 'Plan only, nothing was changed.'; return }

if ($do -contains 'aether') { Assert-AetherClosed }
if ($do -contains 'caspar') {
    $exeDir = Split-Path -Parent $paths.casparConfig
    if (Get-Process -Name casparcg -ErrorAction SilentlyContinue | Where-Object { -not $_.Path -or (Split-Path -Parent $_.Path) -in $exeDir, $presentEngine }) { throw 'Close CasparCG first.' }
}
if ($do -contains 'transcoder') { Assert-TranscoderReadable $paths.transcoderData; Assert-TranscoderStopped $paths.transcoderData }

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
        $text = if (Test-Path -LiteralPath $src) { Restore-Secrets (Read-Utf8 $src) } else { '{}' }
        # A copy of Aether 4 has no place for a key that 3.x kept in its files. Put it there: Aether 4
        # moves it to Credential Manager at its next start.
        foreach ($k in $SecretJsonKeys) {
            if (-not $keep[$k] -or $text -match (Get-JsonSecretPattern $k)) { continue }
            $comma = if ($text -match '^\s*\{\s*\}\s*$') { '' } else { ',' }
            $at = $text.IndexOf('{') + 1
            $text = $text.Insert($at, ' "' + $k + '": "' + $keep[$k] + '"' + $comma)
        }
        if ($text -ne '{}') { Write-Utf8 $rc $text }

        # The whole WebView folder goes aside: a newer Aether or WebView2 may have changed the rest of it.
        Move-Aside (Join-Path $paths.aetherLocal 'EBWebView')
        $json = Read-JsonTexts (Read-Utf8 (Join-Path $Backup 'aether\localstorage.json'))
        $items = New-Object 'Collections.Generic.Dictionary[string,string]'
        foreach ($k in $json.Keys) { $items[$k] = Restore-Secrets $json[$k] }
        [Aether.WebViewStorage]::Write($paths.webStorage, $AetherOrigin, $items)
        $check = [Aether.WebViewStorage]::Read($paths.webStorage, $AetherOrigin)
        foreach ($k in $items.Keys) { if ($check[$k] -cne $items[$k]) { throw "Aether's '$k' did not come back intact." } }

        # Credential Manager is not touched, so Aether 4 still has its keys. Aether 3.x looks only in
        # the files, and a copy it made has no "modules" in its settings.
        $copyIsOf3 = (Test-Path -LiteralPath $src) -and (Read-Utf8 $src) -notmatch '"modules"\s*:'
        $retype = @()
        foreach ($k in $SecretJsonKeys) {
            if ($keep[$k]) { continue }
            if (Test-SavedKey $paths.aetherIdentifier $k) { if ($copyIsOf3) { $retype += $k } }
            elseif ((@($manifest.removedSecrets) -match "^$k ").Count) { Write-Warning "Type this key again in Aether's Settings: $k" }
        }
        if ($retype.Count) { Write-Warning "This copy is of Aether 3.x, which cannot read Windows Credential Manager. If you go back to 3.x, type these again in its Settings: $($retype -join ', '). Aether 4 finds them by itself." }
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
        if (Test-Path -LiteralPath $toml) { $token = [regex]::Match((Read-Utf8 $toml), $TomlTokenPattern).Value -replace '^[ \t]*api_token\s*=\s*', '' }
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
    $stuck = @(Undo-Restore $undo $suffix)
    if ($stuck.Count) {
        Write-Host 'These could NOT be put back. Close the program that uses them, then by hand:' -ForegroundColor Red
        foreach ($p in $stuck) {
            if (Test-Path -LiteralPath "$p$suffix") { Write-Host "  rename  $p$suffix  ->  $p" -ForegroundColor Red }
            else { Write-Host "  delete  $p  (it came from the copy)" -ForegroundColor Red }
        }
    } else { Write-Host 'Everything is as it was before.' -ForegroundColor Yellow }
    throw
}
Write-Host ''
Write-Host "Restored: $($do -join ', ')." -ForegroundColor Green
Write-Host 'The data from before is kept here (it still holds your keys):'
foreach ($a in $aside) { Write-Host "  $a" }
