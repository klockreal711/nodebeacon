@echo off
rem Node Status Panel launcher
rem Auto-detects the bundled node.exe (its version folder changes on upgrade).
chcp 65001 >nul
title Node Panel
cd /d "%~dp0"

set "NODE_EXE="
for /d %%D in ("%USERPROFILE%\.workbuddy\binaries\node\versions\*") do (
  if exist "%%~fD\node.exe" set "NODE_EXE=%%~fD\node.exe"
)
if not defined NODE_EXE (
  for /f "delims=" %%i in ('where node 2^>nul') do if not defined NODE_EXE set "NODE_EXE=%%i"
)
if not defined NODE_EXE (
  echo [X] node.exe not found. Install Node or launch via WorkBuddy.
  pause
  exit /b 1
)

netstat -ano | findstr ":7788" | findstr "LISTENING" >nul
if %errorlevel%==0 goto open

start "" http://127.0.0.1:7788
"%NODE_EXE%" server.js
goto end

:open
start "" http://127.0.0.1:7788

:end
