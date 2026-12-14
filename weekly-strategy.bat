@echo off
REM ============================================================
REM  weekly-strategy.bat — Syncs the Indian Equity Stock Picker
REM  skill from Google Drive and runs the weekly strategy build.
REM  Register weekly with: powershell -ExecutionPolicy Bypass -File schedule-weekly.ps1
REM ============================================================
setlocal
cd /d "%~dp0" || exit /b 1
set "LOG=%~dp0weekly-strategy.log"
echo. >> "%LOG%"
echo ================ Weekly strategy %date% %time% ================ >> "%LOG%"

echo [1/3] Syncing stock-picking skill from Google Drive... >> "%LOG%"
powershell -ExecutionPolicy Bypass -File "%~dp0scripts\sync-stock-picker-skill.ps1" >> "%LOG%" 2>&1

echo [2/3] Running Best Picks & Weekly Strategy... >> "%LOG%"
call npm run bestpicks >> "%LOG%" 2>&1
call npm run weekly-strategy >> "%LOG%" 2>&1

echo [3/3] Pushing updated skill & weekly strategy outputs... >> "%LOG%"
git add -f skills\indian-equity-stock-picker\ docs\weekly-strategy.json docs\weekly-strategy.html docs\bestpicks.html docs\bestpicks-tickers.json 2>nul
git diff --cached --quiet
if not errorlevel 1 ( echo   Nothing changed - nothing to push. >> "%LOG%" & goto :end )
git commit -m "data: weekly strategy & skill sync %date%" >> "%LOG%" 2>&1
git push origin master >> "%LOG%" 2>&1

:end
echo ================ End %date% %time% ================ >> "%LOG%"
endlocal
