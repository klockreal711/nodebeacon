@echo off
chcp 936 >nul
setlocal enabledelayedexpansion
title Node Sentinel
cd /d "%~dp0"

set "PORT=7788"
set "NODE_EXE="

rem --- find node.exe from WorkBuddy bundles ---
for /d %%D in ("%USERPROFILE%\.workbuddy\binaries\node\versions\*") do (
  if exist "%%~fD\node.exe" set "NODE_EXE=%%~fD\node.exe"
)
if not defined NODE_EXE (
  for /f "delims=" %%i in ('where node 2^>nul') do if not defined NODE_EXE set "NODE_EXE=%%i"
)

if not defined NODE_EXE (
  echo [X] node.exe not found.
  echo     Expected under: %USERPROFILE%\.workbuddy\binaries\node\versions
  pause
  exit /b 1
)

rem --- already running? ---
set "UP="
for /f "delims=" %%R in ('curl -s -m 2 -o nul -w "%%{http_code}" http://127.0.0.1:%PORT%/api/meta 2^>nul') do set "UP=%%R"
if "!UP!"=="200" goto openwin

rem --- kill stale listener on the port ---
for /f "tokens=5" %%P in ('netstat -ano -p tcp ^| findstr LISTENING ^| findstr ":%PORT% "') do (
  echo [i] clearing stale process %%P
  taskkill /F /PID %%P >nul 2>&1
)
ping -n 2 127.0.0.1 >nul

echo [i] starting service...
start "" /b "%NODE_EXE%" "%~dp0server.js"

rem --- wait until healthy, max 25s ---
set /a TRY=0
:wait
set /a TRY+=1
if !TRY! GTR 50 goto failed
ping -n 2 127.0.0.1 >nul
set "UP="
for /f "delims=" %%R in ('curl -s -m 2 -o nul -w "%%{http_code}" http://127.0.0.1:%PORT%/api/meta 2^>nul') do set "UP=%%R"
if not "!UP!"=="200" goto wait
echo [OK] service ready
goto openwin

:failed
echo.
echo [X] Service did not start within 25s.
echo     1^) port %PORT% occupied by another app
echo     2^) dependencies missing - run: npm install
echo.
pause
exit /b 1

:openwin
set "EDGE=C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
if not exist "%EDGE%" set "EDGE=C:\Program Files\Microsoft\Edge\Application\msedge.exe"
if exist "%EDGE%" (
  start "" "%EDGE%" --app=http://127.0.0.1:%PORT% --window-size=1080,780
) else (
  start "" http://127.0.0.1:%PORT%
)
exit /b 0
