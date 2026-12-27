# Keeps the PC and its screen on for as long as this PowerShell runs, and tells whether it was in standby all the same.
# With the screen off a laptop with Modern Standby goes there on mains power too, and what is measured then does not count.
# No setting of Windows changes: the request ends with the process, however that ends.
Add-Type -Namespace Aether -Name Power -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint flags);'
# Answers what was asked for before, to give back at the end: a script that calls this one may want the screen on for longer.
function Set-Awake([uint32]$State = '0x80000003') {
    # ES_CONTINUOUS, ES_SYSTEM_REQUIRED and ES_DISPLAY_REQUIRED.
    return [Aether.Power]::SetThreadExecutionState($State)
}
# When the PC was in standby since $From: Kernel-Power writes 506 on the way in and 507 on the way out. Empty if it was not.
function Get-Standby([datetime]$From) {
    $events = @(Get-WinEvent -FilterHashtable @{ LogName = 'System'; ProviderName = 'Microsoft-Windows-Kernel-Power'; Id = 506, 507 } -MaxEvents 500 -ErrorAction SilentlyContinue | Sort-Object TimeCreated, RecordId)
    $before = @($events | Where-Object { $_.TimeCreated -lt $From }) | Select-Object -Last 1
    $since = @($events | Where-Object { $_.TimeCreated -ge $From -and $_.Id -eq 506 } | ForEach-Object { $_.TimeCreated.ToString('HH:mm:ss') })
    if ($before -and $before.Id -eq 506) { $since = @('the start') + $since }
    return ($since -join ', ')
}
