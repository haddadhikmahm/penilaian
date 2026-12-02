@echo off
setlocal enabledelayedexpansion

powershell.exe -NoProfile -Command "try { $r = Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:8765/api/health' -TimeoutSec 1; $d = $r.Content | ConvertFrom-Json; if ($r.StatusCode -eq 200 -and $d.version -ge 7) { exit 0 } else { exit 1 } } catch { exit 1 }" >nul 2>nul
if not errorlevel 1 goto open

for /f "tokens=5" %%p in ('netstat -ano ^| findstr ":8765 " ^| findstr "LISTENING"') do (
    if not "%%p"=="4" if not "%%p"=="0" taskkill /PID %%p /F >nul 2>nul
)
taskkill /FI "WINDOWTITLE eq EvalRank Local Server*" /T /F >nul 2>nul
powershell.exe -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*EvalRankServer.ps1*' -or $_.CommandLine -like '*local-server.js*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }" >nul 2>nul
timeout /t 1 /nobreak >nul

set "NODE_EXE="
where node >nul 2>nul
if not errorlevel 1 (
    for /f "delims=" %%n in ('where node') do (
        if not defined NODE_EXE set "NODE_EXE=%%n"
    )
)
if not defined NODE_EXE (
    for /d %%d in ("D:\laragon\bin\nodejs\node-*") do (
        if exist "%%~fd\node.exe" set "NODE_EXE=%%~fd\node.exe"
    )
)
if not defined NODE_EXE if exist "C:\Program Files\nodejs\node.exe" set "NODE_EXE=C:\Program Files\nodejs\node.exe"
if not defined NODE_EXE if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "NODE_EXE=%LOCALAPPDATA%\Programs\nodejs\node.exe"

if defined NODE_EXE if exist "%~dp0local-server.js" if exist "%~dp0node_modules\fflate\package.json" (
    start /min "EvalRank Local Server" "%NODE_EXE%" "%~dp0local-server.js"
    goto wait_ready
)

start /min "EvalRank Local Server" powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0EvalRankServer.ps1"

:wait_ready
for /L %%i in (1,1,15) do (
    powershell.exe -NoProfile -Command "try { $r = Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:8765/api/health' -TimeoutSec 1; $d = $r.Content | ConvertFrom-Json; if ($r.StatusCode -eq 200 -and $d.version -ge 7) { exit 0 } else { exit 1 } } catch { exit 1 }" >nul 2>nul
    if not errorlevel 1 goto open
    timeout /t 1 /nobreak >nul
)
echo EvalRank server failed to start. Check the server window for the error.
pause
exit /b 1

:open
start "" "http://127.0.0.1:8765/"
