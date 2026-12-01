@echo off
powershell.exe -NoProfile -Command "try { $r = Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:8765/api/health' -TimeoutSec 1; $d = $r.Content | ConvertFrom-Json; if ($r.StatusCode -eq 200 -and $d.version -eq 6) { exit 0 } else { exit 1 } } catch { exit 1 }" >nul 2>nul
if not errorlevel 1 goto open
for /f "tokens=5" %%p in ('netstat -ano ^| findstr ":8765 " ^| findstr "LISTENING"') do taskkill /PID %%p /F >nul 2>nul
taskkill /FI "WINDOWTITLE eq EvalRank Local Server*" /T /F >nul 2>nul
timeout /t 1 /nobreak >nul
start /min "EvalRank Local Server" powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0EvalRankServer.ps1"
for /L %%i in (1,1,15) do (
    powershell.exe -NoProfile -Command "try { $r = Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:8765/api/health' -TimeoutSec 1; $d = $r.Content | ConvertFrom-Json; if ($r.StatusCode -eq 200 -and $d.version -eq 6) { exit 0 } else { exit 1 } } catch { exit 1 }" >nul 2>nul
    if not errorlevel 1 goto open
    timeout /t 1 /nobreak >nul
)
echo EvalRank server failed to start. Check the server window for the error.
pause
exit /b 1
:open
start "" "http://127.0.0.1:8765/"
