@echo off
title HayMedics Hospital
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo  Node.js is not installed on this computer.
  echo  Install the LTS version from https://nodejs.org  ^(needs internet once^), then double-click START.bat again.
  echo.
  pause
  exit /b 1
)
node -e "const s=require('node:sqlite'); if(!s.backup) process.exit(1)" >nul 2>nul
if errorlevel 1 (
  echo.
  echo  This Node.js is too old. Install the current LTS version from https://nodejs.org, then try again.
  echo.
  pause
  exit /b 1
)
start "" /b cmd /c "timeout /t 3 >nul & start http://localhost:8090"
node --disable-warning=ExperimentalWarning server.js
echo.
echo  HayMedics has stopped. Close this window, or press a key.
pause >nul
