# Registers the Weekly Stock-Picking Strategy as a Windows Scheduled Task.
# Runs weekly-strategy.bat every Sunday at 10:00 AM (syncs SKILL.md from Google Drive
# and runs the 6-stage weekly strategy).
$ErrorActionPreference = 'Stop'
$task = 'Watchlist Weekly Strategy'
$bat  = Join-Path $PSScriptRoot 'weekly-strategy.bat'

$action   = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument ('/c "' + $bat + '"') -WorkingDirectory $PSScriptRoot
$trigger  = New-ScheduledTaskTrigger -Weekly -DaysOfWeek Sunday -At '10:00AM'
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Hours 1)

Register-ScheduledTask -TaskName $task -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null

Write-Host ""
Write-Host "Scheduled '$task':"
Write-Host "  - Runs every Sunday at 10:00 AM (syncs Google Drive SKILL.md + builds weekly strategy)."
Write-Host "  - Test now:  schtasks /run /tn `"$task`""
Write-Host "  - Remove:    schtasks /delete /tn `"$task`" /f"
