# Syncs the Indian Equity Stock Picker skill from Google Drive into skills/indian-equity-stock-picker/
# Drive Folder ID: 1huwrMPO0AFPmeUc35i6K5kAfMIXUmCPa
$ErrorActionPreference = 'Stop'

$RepoRoot  = Split-Path -Parent $PSScriptRoot
$SkillDir  = Join-Path $RepoRoot 'skills\indian-equity-stock-picker'
$ScriptDir = Join-Path $SkillDir 'scripts'

New-Item -ItemType Directory -Force -Path $ScriptDir | Out-Null

$SkillDocId  = '1WYb84yTQUhN9gVcYDjbhutCTancYOUTzkOUu-IqyaBY'
$ScreenerId  = '1xxKorVsqe2MQw1Pv12zCJvH2Q-893N0j'
$ReqsDocId   = '1axLoquqh47fbNGY5lS8IMZonU1U5fuKgGbX3CJcRQLU'

Write-Host "Syncing indian-equity-stock-picker skill from Google Drive..."
gdrive readonly export   $SkillDocId (Join-Path $SkillDir  'SKILL.md')            --format md
gdrive readonly download $ScreenerId --out (Join-Path $ScriptDir 'nifty500_screener.py')
gdrive readonly export   $ReqsDocId  (Join-Path $ScriptDir 'requirements.txt')    --format txt
Write-Host "Done syncing skill from Google Drive."
