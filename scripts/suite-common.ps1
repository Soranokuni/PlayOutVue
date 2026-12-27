# Shared by suite-backup.ps1 and suite-restore.ps1. Uses the caller's parameters.
Set-StrictMode -Version 2
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\webview-storage.ps1"

$AetherOrigin = 'http://tauri.localhost'
$SecretJsonKeys = 'ingestorApiToken', 'aiApiKey'
$Utf8 = New-Object Text.UTF8Encoding $false

# Aether 4 keeps those keys in Windows Credential Manager (src-tauri/src/secrets.rs). The scripts
# only ask whether one is there; they never read it.
Add-Type -Namespace Aether -Name Vault -MemberDefinition @'
[DllImport("advapi32.dll", EntryPoint = "CredReadW", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool Read(string target, int type, int flags, out IntPtr found);
[DllImport("advapi32.dll", EntryPoint = "CredFree")] static extern void Free(IntPtr found);
public static bool Has(string target) { IntPtr p; if (!Read(target, 1, 0, out p)) return false; Free(p); return true; }
'@
function Test-SavedKey([string]$Identifier, [string]$Key) { return [Aether.Vault]::Has("$Identifier/$Key") }

function Read-Utf8([string]$Path) { return [IO.File]::ReadAllText($Path, $Utf8) }
function New-ParentFolder([string]$Path) { $p = Split-Path -Parent $Path; if (-not (Test-Path -LiteralPath $p)) { New-Item -ItemType Directory -Force -Path $p | Out-Null } }
function Write-Utf8([string]$Path, [string]$Text) { New-ParentFolder $Path; [IO.File]::WriteAllText($Path, $Text, $Utf8) }
function Copy-One([string]$From, [string]$To) { New-ParentFolder $To; Copy-Item -LiteralPath $From -Destination $To -Force }
function Copy-Tree([string]$From, [string]$To, [string]$Include = '*', [string[]]$ExcludeNames = @(), [string[]]$ExcludePatterns = @(), [string[]]$ExcludeDirs = @()) {
    $root = (Resolve-Path -LiteralPath $From).Path.TrimEnd('\')
    foreach ($f in Get-ChildItem -LiteralPath $root -Recurse -File -Force) {
        $rel = $f.FullName.Substring($root.Length + 1)
        if ($f.Name -notlike $Include -or $ExcludeNames -contains $f.Name -or $ExcludeDirs -contains ($rel -split '\\')[0]) { continue }
        if (@($ExcludePatterns | Where-Object { $f.Name -like $_ }).Count) { continue }
        Copy-One $f.FullName (Join-Path $To $rel)
    }
}

# Text edits on purpose: ConvertFrom-Json and back would reshape the operator's data.
function Get-JsonSecretPattern([string]$Key) { return '("' + [regex]::Escape($Key) + '"\s*:\s*)"((?:[^"\\]|\\.)*)"' }
function Get-JsonString([string]$Json, [string]$Key) {
    $m = [regex]::Match($Json, (Get-JsonSecretPattern $Key))
    if ($m.Success) { return $m.Groups[2].Value }
    return ''
}
function Set-JsonString([string]$Json, [string]$Key, [string]$RawValue) {
    return [regex]::Replace($Json, (Get-JsonSecretPattern $Key), { param($m) $m.Groups[1].Value + '"' + $RawValue + '"' }.GetNewClosure())
}
function Hide-JsonSecrets([string]$Json, [string]$Where, $Removed) {
    foreach ($k in $SecretJsonKeys) {
        if (Get-JsonString $Json $k) { [void]$Removed.Add("$k in $Where") }
        $Json = Set-JsonString $Json $k ''
    }
    return $Json
}
function ConvertTo-JsonString([string]$Text) {
    $sb = New-Object Text.StringBuilder; [void]$sb.Append('"')
    foreach ($c in $Text.ToCharArray()) {
        $n = [int]$c
        if ($c -eq '"' -or $c -eq '\') { [void]$sb.Append('\').Append($c) }
        elseif ($n -lt 32 -or $n -gt 126) { [void]$sb.AppendFormat('\u{0:x4}', $n) }
        else { [void]$sb.Append($c) }
    }
    return $sb.Append('"').ToString()
}

$TomlTokenPattern = '(?m)^([ \t]*api_token\s*=\s*)(?:"((?:[^"\\]|\\.)*)"|''([^'']*)'')'
# A token that was only commented out must not enter a copy either. Only for removing.
$TomlAnyTokenPattern = $TomlTokenPattern.Replace('^([ \t]*api_token', '^([ \t]*#?[ \t]*api_token')
function Get-TomlString([string]$Toml, [string]$Key) {
    $m = [regex]::Match($Toml, "(?m)^\s*$Key\s*=\s*(?:""((?:[^""\\]|\\.)*)""|'([^']*)')")
    if (-not $m.Success) { return '' }
    if ($m.Groups[2].Success) { return $m.Groups[2].Value }
    return ($m.Groups[1].Value -replace '\\(.)', '$1')
}
function Hide-TomlSecrets([string]$Toml, $Removed) {
    $clean = [regex]::Replace($Toml, $TomlAnyTokenPattern, '$1""')
    if ($clean -cne $Toml) { [void]$Removed.Add('api_token in config.toml') }
    return $clean
}

function Assert-AetherClosed {
    # The profile's own instance is the one that matters; any Aether is refused, to be safe.
    if (Get-Process -Name 'playout_app', 'Aether' -ErrorAction SilentlyContinue) { throw 'Close Aether first: it writes its rundown and settings while it runs.' }
}
function Test-TranscoderRunning([string]$Data) {
    $lock = Join-Path $Data 'playout-transcode.lock'
    if (-not (Test-Path -LiteralPath $lock)) { return $false }
    # The file holds the owner's process id, and stays behind after a crash.
    $owner = 0
    if (-not [int]::TryParse((Read-Utf8 $lock).Trim(), [ref]$owner)) { return $false }
    return [bool](Get-Process -Id $owner -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -eq 'PlayoutTranscode' })
}

function Assert-TranscoderStopped([string]$Data) {
    $stop = 'Stop the transcoder first (service "PlayoutTranscode").'
    if (Test-TranscoderRunning $Data) { throw $stop }
    # One that runs on this folder without its lock, or that does not say where its data is.
    foreach ($p in @(Get-CimInstance Win32_Process -Filter "Name='PlayoutTranscode.exe'")) {
        $folders = @(Join-Path $env:ProgramData 'PlayoutTranscode'; if ($p.ExecutablePath) { Split-Path -Parent $p.ExecutablePath })
        if ("$($p.CommandLine)" -match '--data-dir[ =]+(?:"([^"]+)"|(\S+))') { $folders = @("$($Matches[1])$($Matches[2])") }
        elseif (-not $p.CommandLine) { throw $stop }
        if (@($folders | ForEach-Object { $_.TrimEnd('\', '/').Replace('/', '\') }) -contains $Data.TrimEnd('\')) { throw $stop }
    }
}
# Join-Path fails on a drive that is not there any more.
function Test-HasDatabase([string]$Folder) { return [bool]($Folder -and [IO.File]::Exists([IO.Path]::Combine($Folder, 'media_assets.db'))) }

# Takes the restored files away and puts the previous ones back, last one first. Returns what
# could not be put back. One file that cannot move must not leave the rest behind.
function Undo-Restore([Collections.Stack]$Undo, [string]$Suffix, [int]$Tries = 5) {
    while ($Undo.Count) {
        $p = $Undo.Pop()
        for ($try = 1; $try -le $Tries; $try++) {
            try {
                if ((Test-Path -LiteralPath $p) -and -not (Test-Path -LiteralPath "$p.failed$Suffix")) { Move-Item -LiteralPath $p -Destination "$p.failed$Suffix" }
                if (Test-Path -LiteralPath "$p$Suffix") { Move-Item -LiteralPath "$p$Suffix" -Destination $p }
                break
            } catch {
                # An antivirus lets go after a moment.
                if ($try -eq $Tries) { $p } else { Start-Sleep -Milliseconds 400 }
            }
        }
    }
}

function Get-TemplatesFolder([string]$ConfigText, [string]$ConfigFolder) {
    $m = [regex]::Match($ConfigText, '<template-path>([^<]+)</template-path>')
    $rel = 'template'; if ($m.Success) { $rel = $m.Groups[1].Value }
    if (-not [IO.Path]::IsPathRooted($rel)) { $rel = Join-Path $ConfigFolder $rel }
    return [IO.Path]::GetFullPath($rel).TrimEnd('\')
}
# Name and text of every entry. PowerShell 7 would turn a text that looks like a date into a date.
function Read-JsonTexts([string]$Json) {
    $out = New-Object 'Collections.Generic.Dictionary[string,string]'
    if ($PSVersionTable.PSVersion.Major -ge 6) {
        $doc = [Text.Json.JsonDocument]::Parse($Json)
        try { foreach ($p in $doc.RootElement.EnumerateObject()) { $out[$p.Name] = $p.Value.GetString() } } finally { $doc.Dispose() }
    } else {
        foreach ($p in ($Json | ConvertFrom-Json).PSObject.Properties) { $out[$p.Name] = $p.Value }
    }
    return , $out
}

# The installer of the transcoder closes this folder to ordinary users: its config.toml holds the token.
# Test-Path does not say that: the files can seem not to be there, and a copy without them only warns.
function Assert-TranscoderReadable([string]$Data) {
    if (-not $Data -or -not [IO.Directory]::Exists($Data)) { return }
    $toml = Join-Path $Data 'config.toml'
    try {
        if ([IO.Directory]::GetFiles($Data) -contains $toml) { [IO.File]::Open($toml, 'Open', 'Read', 'ReadWrite, Delete').Dispose() }
    } catch {
        if ($_.Exception.GetBaseException() -isnot [UnauthorizedAccessException]) { throw }
        throw "Cannot read the transcoder's data: $toml is closed to ordinary users. Open PowerShell with 'Run as administrator', as the same Windows user who opens Aether, and run this again."
    }
}

function Resolve-SuitePaths {
    # Order: parameter, what Aether is set to use, the usual install place.
    $id = 'com.playout.client'; if ($AetherProfile) { $id = "$id.$($AetherProfile.ToLowerInvariant())" }
    $roaming = $AetherRoaming; if (-not $roaming) { $roaming = Join-Path $env:APPDATA $id }
    $local = $AetherLocal; if (-not $local) { $local = Join-Path $env:LOCALAPPDATA $id }
    $config = $CasparConfig; $templates = $null
    $rc = Join-Path $roaming 'runtime_config.json'
    if (-not $config -and (Test-Path -LiteralPath $rc)) {
        $s = Read-Utf8 $rc | ConvertFrom-Json
        $names = $s.PSObject.Properties.Name
        if ($names -contains 'casparcgExecutablePath' -and $s.casparcgExecutablePath) {
            $folder = $s.casparcgExecutablePath; if ($folder -match '(?i)\.exe$') { $folder = Split-Path -Parent $folder }
            $file = 'casparcg.config'; if ($names -contains 'casparcgConfigFilename' -and $s.casparcgConfigFilename) { $file = $s.casparcgConfigFilename }
            $config = if ([IO.Path]::IsPathRooted($file)) { $file } else { Join-Path $folder $file }
        }
    }
    if ($config -and (Test-Path -LiteralPath $config)) {
        $templates = Get-TemplatesFolder (Read-Utf8 $config) (Split-Path -Parent $config)
    }
    $data = $TranscoderData; if (-not $data) { $data = $env:PLAYOUT_TRANSCODE_DATA }
    $told = [bool]$data; if (-not $told) { $data = Join-Path $env:ProgramData 'PlayoutTranscode' }
    if (-not $told -and -not (Test-Path -LiteralPath $data)) {
        # A portable build keeps its data beside its exe.
        $running = Get-Process -Name PlayoutTranscode -ErrorAction SilentlyContinue | Where-Object Path | Select-Object -First 1
        if ($running) { $data = Split-Path -Parent $running.Path }
    }
    return [ordered]@{
        aetherIdentifier = $id
        aetherRoaming = $roaming; aetherLocal = $local
        webStorage = (Join-Path $local 'EBWebView\Default\Local Storage\leveldb')
        casparConfig = $config; casparTemplates = $templates; transcoderData = $data; mediaTarget = $null
    }
}
