$ErrorActionPreference = 'Stop'
$taskName = 'Spideyy Agent Control Plane'
$userId = "$env:USERDOMAIN\$env:USERNAME"
$pwsh = Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
$runner = Join-Path $PSScriptRoot 'watch-device-control.ps1'
$argument = '-WindowStyle Hidden -NoProfile -ExecutionPolicy Bypass -File "' + $runner + '"'
$action = New-ScheduledTaskAction -Execute $pwsh -Argument $argument
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $userId
# Re-check every 5 minutes: if the watchdog was closed, this starts it again; IgnoreNew skips it while it runs.
$trigger.Repetition = (New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 5)).Repetition
$principal = New-ScheduledTaskPrincipal -UserId $userId -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Description 'Starts and monitors the local OpenWA, Ollama, and Spideyy agent status services after sign-in.' -Force | Out-Null
Write-Output "Created the current-user logon task: $taskName"
