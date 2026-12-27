#requires -Version 5.1
# Backs up and restores a made-up suite in a temporary folder. Touches nothing else. Run by CI.
$ErrorActionPreference = 'Stop'
# A profile nobody uses, so the keys of this PC are never looked at.
$AetherProfile = "selftest-$PID"; $AetherRoaming = ''; $AetherLocal = ''; $CasparConfig = ''; $TranscoderData = ''
. "$PSScriptRoot\suite-common.ps1"
$root = Join-Path ([IO.Path]::GetTempPath()) "aether-suite-selftest-$PID"
if (Test-Path -LiteralPath $root) { throw "Already exists: $root" }
$web = "$root\local\EBWebView\Default\Local Storage\leveldb"
$common = @{ AetherProfile = $AetherProfile; AetherRoaming = "$root\roaming"; AetherLocal = "$root\local"; TranscoderData = "$root\tc" }
$script:failed = 0
function Test-That([string]$Name, [bool]$Ok) { if ($Ok) { Write-Host "ok    $Name" } else { Write-Host "FAIL  $Name" -ForegroundColor Red; $script:failed++ } }
function New-Settings([string]$Theme, [string]$Token, [string]$Ai) { return '{"theme":"' + $Theme + '","ingestorApiToken":"' + $Token + '","aiApiKey":"' + $Ai + '","tags":["ΤΠ"],"n":1.50}' }
function Write-Storage([string]$Settings, [string]$Rundown) {
    if (Test-Path -LiteralPath $web) { Remove-Item -LiteralPath $web -Recurse -Force }
    $d = New-Object 'Collections.Generic.Dictionary[string,string]'; $d['settings'] = $Settings; $d['rundown'] = $Rundown; $d['layout.leftWidth'] = '320'
    [Aether.WebViewStorage]::Write($web, $AetherOrigin, $d)
}
function Get-Snapshot {
    # Everything live, without what earlier restores moved aside.
    $lines = foreach ($f in Get-ChildItem -LiteralPath $root -Recurse -File -Force | Where-Object { $_.FullName -notlike "$root\copies*" -and $_.FullName -notlike '*.before-restore-*' }) {
        '{0} {1}' -f $f.FullName, (Get-FileHash -LiteralPath $f.FullName).Hash
    }
    return (($lines | Sort-Object) -join "`n")
}
$rundown = '{"playlists":[{"name":"Βραδινή ζώνη \"Α\"","items":[]}],"pad":"' + ('ω' * 60000) + '"}'

try {
    # The suite as it is on the day of the copy.
    $old = New-Settings 'dark' 'OLD-tok\"en' 'sk-OLD'
    Write-Storage $old $rundown
    Write-Utf8 "$root\roaming\runtime_config.json" ('{ "ingestorApiToken": "OLD-tok\"en", "aiApiKey": "sk-OLD", "casparcgExecutablePath": "' + "$root\cg\casparcg.exe".Replace('\', '\\') + '", "casparcgConfigFilename": "casparcg.config" }')
    Write-Utf8 "$root\roaming\recovery\checkpoint.json" '{"a":1}'
    Write-Utf8 "$root\roaming\caspar-playout.log" 'log sk-OLD'
    Write-Utf8 "$root\roaming\graphics\bank.db" 'old bank'; Write-Utf8 "$root\roaming\graphics\bank.db-wal" 'old bank wal'
    Write-Utf8 "$root\roaming\graphics\assets\ab\abcd" 'old picture'
    Write-Utf8 "$root\cg\casparcg.config" '<configuration><paths><template-path>template/</template-path></paths></configuration>'
    Write-Utf8 "$root\cg\template\playout\advisory.html" 'old template'
    Write-Utf8 "$root\tc\config.toml" ("[paths]`ntarget_folder = '$root\media'`n[server]`nweb_port = 4353`napi_token = `"OLD-server-token`"`n")
    Write-Utf8 "$root\tc\media_assets.db" 'old db'
    Write-Utf8 "$root\media\sidecars\a.uuid.json" '{"trim":1}'
    Write-Utf8 "$root\media\videos\a.mp4" 'video'

    & "$PSScriptRoot\suite-backup.ps1" -Destination "$root\copies" @common 6>$null
    $copy = (Get-ChildItem -LiteralPath "$root\copies" -Directory | Select-Object -First 1).FullName
    $all = (Get-ChildItem -LiteralPath $copy -Recurse -File | ForEach-Object { [Text.Encoding]::UTF8.GetString([IO.File]::ReadAllBytes($_.FullName)) }) -join "`n"
    Test-That 'no key or token in the copy' ($all -notmatch 'OLD-tok|sk-OLD|OLD-server')
    Test-That 'no video in the copy' (-not (Get-ChildItem -LiteralPath $copy -Recurse -Filter '*.mp4'))

    # As the installer of the transcoder leaves its folder, for whoever runs this.
    $me = '*' + [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    [void](& icacls.exe "$root\tc" /deny "${me}:(OI)(CI)(RX)")
    $said = ''; $restoreSaid = ''; $isSeen = $true
    $noFolder = $common.Clone(); $noFolder.Remove('TranscoderData')
    try {
        $isSeen = [IO.File]::Exists("$root\tc\media_assets.db")
        try { & "$PSScriptRoot\suite-backup.ps1" -Destination "$root\copies-closed" @common 6>$null 3>$null } catch { $said = "$_" }
        try { & "$PSScriptRoot\suite-restore.ps1" -Backup $copy @noFolder 6>$null 3>$null } catch { $restoreSaid = "$_" }
    } finally { [void](& icacls.exe "$root\tc" /remove:d $me) }
    Test-That 'a closed transcoder folder: its files do not seem to be there' (-not $isSeen)
    Test-That 'a closed transcoder folder: the backup says why, and leaves no copy' ($said -like '*config.toml*administrator*' -and -not (Test-Path -LiteralPath "$root\copies-closed"))
    Test-That 'a closed transcoder folder: the restore says why, also when it looks for the folder itself' ($restoreSaid -like '*config.toml*administrator*' -and -not (Get-ChildItem -LiteralPath $root -Recurse -Filter '*.before-restore-*'))

    # Later: a newer version changed everything, and the keys were replaced.
    Write-Storage (New-Settings 'light' 'NEW-token$1' 'sk-NEW') '{"playlists":[]}'
    Write-Utf8 "$root\roaming\runtime_config.json" ((Read-Utf8 "$root\roaming\runtime_config.json").Replace('OLD-tok\"en', 'NEW-token$1').Replace('sk-OLD', 'sk-NEW'))
    Write-Utf8 "$root\roaming\new-in-4.db" 'x'
    Write-Utf8 "$root\roaming\graphics\bank.db" 'new bank'; Write-Utf8 "$root\roaming\graphics\bank.db-wal" 'new bank wal'
    Remove-Item -LiteralPath "$root\roaming\graphics\assets" -Recurse
    Write-Utf8 "$root\cg\template\playout\advisory.html" 'new template'
    Write-Utf8 "$root\tc\config.toml" ((Read-Utf8 "$root\tc\config.toml").Replace('OLD-server-token', 'NEW-server$1').Replace('4353', '9999'))
    Write-Utf8 "$root\tc\media_assets.db" 'new db'; Write-Utf8 "$root\tc\media_assets.db-wal" 'new wal'
    Write-Utf8 "$root\media\sidecars\a.uuid.json" '{"trim":2}'; Write-Utf8 "$root\media\sidecars\b.uuid.json" '{"trim":9}'
    $before = Get-Snapshot

    & "$PSScriptRoot\suite-restore.ps1" -Backup $copy -Plan @common 6>$null
    Test-That '-Plan changes nothing' ((Get-Snapshot) -ceq $before)

    $sidecar = Join-Path $copy 'transcoder\target\sidecars\a.uuid.json'
    Write-Utf8 $sidecar '{"trim":7}'
    $refused = $false; try { & "$PSScriptRoot\suite-restore.ps1" -Backup $copy @common 6>$null } catch { $refused = $true }
    Test-That 'a damaged copy is refused and nothing changes' ($refused -and (Get-Snapshot) -ceq $before)
    Write-Utf8 $sidecar '{"trim":1}'

    # A file held open by another program, met near the end of the restore.
    $hold = [IO.File]::Open("$root\media\sidecars\a.uuid.json", 'Open', 'Read', 'Read')
    $stopped = $false; try { & "$PSScriptRoot\suite-restore.ps1" -Backup $copy @common 6>$null 3>$null } catch { $stopped = $true } finally { $hold.Dispose() }
    $after = (Get-Snapshot) -split "`n" | Where-Object { $_ -notlike '*.failed.before-restore-*' }
    Test-That 'a restore that fails half way puts everything back' ($stopped -and ($after -join "`n") -ceq $before)

    # The way back meets an error of its own: the middle one of three cannot move.
    $way = "$root\way"; $undo = New-Object Collections.Stack
    foreach ($n in 'one', 'two', 'three') { Write-Utf8 "$way\$n.txt" 'restored'; Write-Utf8 "$way\$n.txt.aside" 'before'; $undo.Push("$way\$n.txt") }
    Write-Utf8 "$way\new.txt" 'restored'; $undo.Push("$way\new.txt")
    $hold = [IO.File]::Open("$way\two.txt", 'Open', 'Read', 'Read')
    $stuck = @(Undo-Restore $undo '.aside' 2); $hold.Dispose()
    Test-That 'a way back that meets an error still does the rest, and says what is left' (
        "$stuck" -eq "$way\two.txt" -and (Read-Utf8 "$way\one.txt") -eq 'before' -and (Read-Utf8 "$way\three.txt") -eq 'before' -and
        (Read-Utf8 "$way\two.txt.aside") -eq 'before' -and -not (Test-Path -LiteralPath "$way\new.txt"))
    Remove-Item -LiteralPath $way -Recurse

    # CasparCG was reinstalled with another templates folder, and the transcoder is a portable
    # build that is stopped: only the copy knows where its data is.
    Write-Utf8 "$root\cg\casparcg.config" '<configuration><paths><template-path>template-new/</template-path></paths></configuration>'
    Write-Utf8 "$root\cg\template-new\playout\advisory.html" 'newest template'
    # And Aether was pointed to another engine since.
    Write-Utf8 "$root\cg2\casparcg.config" '<configuration/>'
    Write-Utf8 "$root\roaming\runtime_config.json" ((Read-Utf8 "$root\roaming\runtime_config.json").Replace('\\cg\\', '\\cg2\\'))
    $less = @{ AetherProfile = $AetherProfile; AetherRoaming = $common.AetherRoaming; AetherLocal = $common.AetherLocal }

    Start-Sleep -Seconds 1
    & "$PSScriptRoot\suite-restore.ps1" -Backup $copy @less 6>$null 3>$null
    $now = [Aether.WebViewStorage]::Read($web, $AetherOrigin)
    Test-That 'rundown is back, letter by letter' ($now['rundown'] -ceq $rundown)
    Test-That 'settings are back with the keys of this PC' ($now['settings'] -ceq (New-Settings 'dark' 'NEW-token$1' 'sk-NEW'))
    $rc = Read-Utf8 "$root\roaming\runtime_config.json"
    Test-That 'runtime_config.json has the keys of this PC' ($rc.Contains('NEW-token$1') -and $rc.Contains('sk-NEW') -and ($rc | ConvertFrom-Json).casparcgConfigFilename -eq 'casparcg.config')
    $bank = "$root\roaming\graphics"
    Test-That 'graphics bank is back with its own journal and pictures' ((Read-Utf8 "$bank\bank.db") -eq 'old bank' -and (Read-Utf8 "$bank\bank.db-wal") -eq 'old bank wal' -and (Read-Utf8 "$bank\assets\ab\abcd") -eq 'old picture')
    Test-That 'files of the newer version are out of the way' (-not (Test-Path -LiteralPath "$root\roaming\new-in-4.db"))
    Test-That 'template is back, where the restored config looks for it' ((Read-Utf8 "$root\cg\template\playout\advisory.html") -eq 'old template' -and (Read-Utf8 "$root\cg\template-new\playout\advisory.html") -eq 'newest template')
    Test-That 'the engine config goes where the restored Aether looks' ((Read-Utf8 "$root\cg\casparcg.config").Contains('>template/<') -and (Read-Utf8 "$root\cg2\casparcg.config") -eq '<configuration/>')
    $toml = Read-Utf8 "$root\tc\config.toml"
    Test-That 'transcoder config is back with the token of this PC' ($toml.Contains('api_token = "NEW-server$1"') -and $toml.Contains('4353'))
    Test-That 'transcoder database is back, without the newer journal' ((Read-Utf8 "$root\tc\media_assets.db") -eq 'old db' -and -not (Test-Path -LiteralPath "$root\tc\media_assets.db-wal"))
    Test-That 'sidecars: old one back, later one kept' ((Read-Utf8 "$root\media\sidecars\a.uuid.json") -eq '{"trim":1}' -and (Test-Path -LiteralPath "$root\media\sidecars\b.uuid.json"))
    Remove-Item -LiteralPath "$root\cg\casparcg.config"; Write-Utf8 "$root\cg\template\playout\advisory.html" 'broken'
    Start-Sleep -Seconds 1
    & "$PSScriptRoot\suite-restore.ps1" -Backup $copy -Only caspar @less 6>$null 3>$null
    Test-That 'templates come back also when casparcg.config is gone' ((Read-Utf8 "$root\cg\template\playout\advisory.html") -eq 'old template')
    Remove-Item -LiteralPath "$root\tc\media_assets.db"
    $refused = ''; try { $env:PLAYOUT_TRANSCODE_DATA = "$root\nowhere"; & "$PSScriptRoot\suite-restore.ps1" -Backup $copy -Only transcoder @less 6>$null 3>$null } catch { $refused = $_.Exception.Message } finally { $env:PLAYOUT_TRANSCODE_DATA = $null }
    Test-That 'a transcoder that cannot be found is not made up' ($refused -like '*-TranscoderData*' -and -not (Test-Path -LiteralPath "$root\nowhere"))
    Write-Utf8 "$root\tc\media_assets.db" 'a'; Write-Utf8 "$root\tc2\media_assets.db" 'b'
    $refused = ''; try { $env:PLAYOUT_TRANSCODE_DATA = "$root\tc2"; & "$PSScriptRoot\suite-restore.ps1" -Backup $copy -Only transcoder @less 6>$null 3>$null } catch { $refused = $_.Exception.Message } finally { $env:PLAYOUT_TRANSCODE_DATA = $null }
    Test-That 'of two transcoders the operator chooses' ($refused -like 'Two folders*' -and (Read-Utf8 "$root\tc\media_assets.db") -eq 'a' -and (Read-Utf8 "$root\tc2\media_assets.db") -eq 'b')
    Test-That 'a text that looks like a date stays a text' ((Read-JsonTexts '{"a":"2026-12-24T10:00:00Z"}')['a'] -ceq '2026-12-24T10:00:00Z')
    $toml = "# api_token = `"OLD`"`napi_token = `"REAL`"`n"
    Test-That 'a commented-out token is not taken for the real one' ([regex]::Match($toml, $TomlTokenPattern).Value -eq 'api_token = "REAL"' -and (Get-TomlString $toml 'api_token') -eq 'REAL')
    Test-That 'a commented-out token is removed' (-not (Hide-TomlSecrets '# api_token = "SECRET"' (New-Object Collections.ArrayList)).Contains('SECRET'))

    # Aether 4: the keys are in Windows Credential Manager and in no file.
    foreach ($k in $SecretJsonKeys) { [void](& cmdkey.exe "/generic:com.playout.client.$AetherProfile/$k" /user:Aether "/pass:vault-$k") }
    Test-That 'a key in Windows Credential Manager is seen' ((Test-SavedKey "com.playout.client.$AetherProfile" 'aiApiKey') -and -not (Test-SavedKey "com.playout.client.$AetherProfile" 'other'))
    Write-Storage '{"theme":"dark"}' $rundown
    Write-Utf8 "$root\roaming\runtime_config.json" ('{ "modules": { "studio": true }, "casparcgExecutablePath": "' + "$root\cg\casparcg.exe".Replace('\', '\\') + '" }')
    Write-Utf8 "$root\roaming\runtime_config.json.77.0.tmp" '{ "aiApiKey": "vault-left-by-a-power-cut" }'
    & "$PSScriptRoot\suite-backup.ps1" -Destination "$root\copies-4" -SkipTranscoder -SkipCaspar @common 6>$null 3>$null
    $copy4 = (Get-ChildItem -LiteralPath "$root\copies-4" -Directory | Select-Object -First 1).FullName
    $all = (Get-ChildItem -LiteralPath $copy4 -Recurse -File | ForEach-Object { [Text.Encoding]::UTF8.GetString([IO.File]::ReadAllBytes($_.FullName)) }) -join "`n"
    Test-That 'a copy of Aether 4 holds no key, and says which ones it left out' ($all -notmatch 'vault-' -and $all -match 'aiApiKey in Windows Credential Manager')
    Start-Sleep -Seconds 1
    $said = (& "$PSScriptRoot\suite-restore.ps1" -Backup $copy4 -Only aether @less 6>$null 3>&1) -join ' '
    Test-That 'back to the same version: the keys are still there and nothing is asked' (-not $said -and (Test-SavedKey "com.playout.client.$AetherProfile" 'ingestorApiToken'))
    Start-Sleep -Seconds 1
    $said = (& "$PSScriptRoot\suite-restore.ps1" -Backup $copy -Only aether @less 6>$null 3>&1) -join ' '
    Test-That 'back to 3.x: it says which keys to type again' ($said -match 'type these again.*ingestorApiToken, aiApiKey')
    [void](& cmdkey.exe "/delete:com.playout.client.$AetherProfile/aiApiKey")
    Start-Sleep -Seconds 1
    Write-Storage '{"theme":"dark"}' $rundown; Write-Utf8 "$root\roaming\runtime_config.json" '{ "modules": {} }'
    $said = (& "$PSScriptRoot\suite-restore.ps1" -Backup $copy4 -Only aether @less 6>$null 3>&1) -join ' '
    Test-That 'a key that is nowhere any more is asked for' ($said -match 'Type this key again.*aiApiKey' -and $said -notmatch 'ingestorApiToken')
    Start-Sleep -Seconds 1
    Write-Storage (New-Settings 'dark' 'typed-in-3$1' '') $rundown; Write-Utf8 "$root\roaming\runtime_config.json" '{ "ingestorApiToken": "typed-in-3$1", "aiApiKey": "" }'
    $said = (& "$PSScriptRoot\suite-restore.ps1" -Backup $copy4 -Only aether @less 6>$null 3>&1) -join ' '
    Test-That 'back to 4 from 3.x: a key typed in 3.x waits in the settings file' ((Read-Utf8 "$root\roaming\runtime_config.json" | ConvertFrom-Json).ingestorApiToken -ceq 'typed-in-3$1' -and $said -match 'Type this key again.*aiApiKey')
    Test-That 'the data from before is still there' (@(Get-ChildItem -LiteralPath $root -Recurse -Filter 'new-in-4.db').Count -ge 1)

    # The parts of measure.ps1 that decide what is written down, without running it.
    $ast = [Management.Automation.Language.Parser]::ParseFile("$PSScriptRoot\measure.ps1", [ref]$null, [ref]$null)
    foreach ($f in $ast.FindAll({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -in 'Get-TakeMoment', 'Test-Secret', 'Hide-Personal', 'Get-RatingLook', 'Get-BakedPreset', 'Get-TemplateFiles', 'Get-ShownPath' }, $true)) { . ([scriptblock]::Create($f.Extent.Text)) }
    $Channel = 1; $VideoLayer = 10; $invariant = [Globalization.CultureInfo]::InvariantCulture
    $start = [DateTime]::new(2026, 12, 24, 12, 0, 0, [DateTimeKind]::Local)
    $say = { param($s, $text) "[$($start.AddSeconds($s).ToString('yyyy-MM-dd HH:mm:ss.fff'))] [info]    Received message from 127.0.0.1: $text\r\n" }
    $lines = @((& $say 0 'LOADBG 1-10 "a" TAG row-1'), (& $say 0.2 'QUEUE 1-10 "b" TAG row-2'), (& $say 0.3 'QUEUE 1-10 "c" TAG row-3 EXPECT row-1'),
        (& $say 5 'LOADBG 1-10 "b" TAG row-2'), (& $say 5.2 'CLEAR 1-10 AFTER row-2'), (& $say 9 'LOADBG 1-10 "b" TAG row-2:t5'), (& $say 12 'LOADBG 1-10 "b" TAG row-2'))
    $onAir = ($start.AddSeconds(5.08).ToUniversalTime() - [DateTime]::new(1970, 1, 1, 0, 0, 0, [DateTimeKind]::Utc)).TotalMilliseconds
    Test-That 'Take: counts from the command that took the row' ([Math]::Round($onAir - (Get-TakeMoment $lines 'row-2' $onAir)) -eq 80)
    Test-That 'Take: a row that was only queued has no answer' ($null -eq (Get-TakeMoment $lines 'row-3' $onAir))
    Test-That 'stream keys are masked in every spelling' ((Test-Secret 'args' '-codec:v libx264 -passphrase X') -and (Test-Secret 'args' '-rtmp_playpath X -f flv') -and (Test-Secret 'path' 'rtmp://a/b') -and -not (Test-Secret 'video-mode' '1080i5000'))
    $baked = Get-BakedPreset ([IO.File]::ReadAllText("$PSScriptRoot\..\public\templates\playout\advisory.html"))
    $noted = New-Object Collections.ArrayList; function Add-Note([string]$Text) { [void]$noted.Add($Text) }
    Test-That 'the settings inside a deployed template are read' ($baked -and $baked.wordmark -and $baked.displayMode)
    Test-That 'a fixed text or a hidden badge is reported' ((Get-RatingLook 'x' ('{"displayMode":"combo","customText":"16"}' | ConvertFrom-Json)).risk -and (Get-RatingLook 'x' ('{"displayMode":"logo","customText":""}' | ConvertFrom-Json)).risk -and -not (Get-RatingLook 'x' ('{"displayMode":"combo","customText":""}' | ConvertFrom-Json)).risk)
    Test-That 'an empty preset is no error, and an unreadable one is not called fine' ((Get-RatingLook 'x' ('{}' | ConvertFrom-Json)).read -and -not (Get-RatingLook 'x' $null).read)
    Write-Utf8 "$root\eng\look\playout\advisory.html" 'x'; Write-Utf8 "$root\eng\template\playout\advisory.html" 'x'
    Test-That 'the templates folder is found, also with a line break around it' (@(Get-TemplateFiles "$root\eng" "`n  look/`n").Count -eq 2 -and @(Get-TemplateFiles "$root\eng" 'a|<b').Count -eq 1)
    $noted.Clear(); [void](Get-TemplateFiles "$root\eng" 'look'); $quiet = $noted.Count; [void](Get-TemplateFiles "$root\eng" 'gone')
    Test-That 'a templates folder that is not there is said, also when a default one is' ($quiet -eq 0 -and $noted.Count -eq 1)
    Test-That 'a secret in the templates path is not shown' ((Get-ShownPath 'D:\token look\playout\advisory.html') -notlike '*look*' -and (Get-ShownPath 'D:\cg\template\x') -like '*template*')
    Test-That 'user names are masked' ((Hide-Personal 'C:\Users\Someone\AppData\x') -notlike '*Someone*')
} finally {
    foreach ($k in $SecretJsonKeys) { if (Test-SavedKey "com.playout.client.$AetherProfile" $k) { [void](& cmdkey.exe "/delete:com.playout.client.$AetherProfile/$k") } }
    # Only ever this script's own temporary folder, named after its process id.
    if ($root -like '*aether-suite-selftest-*' -and (Test-Path -LiteralPath $root)) { Remove-Item -LiteralPath $root -Recurse -Force }
}
if ($script:failed) { Write-Host "$script:failed failed" -ForegroundColor Red; exit 1 }
Write-Host 'All passed.' -ForegroundColor Green
