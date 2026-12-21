@echo off
setlocal
cd /d "%~dp0"
title XboxLink - build the Windows app

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo Node.js is required to build XboxLink ^(one time^).
  echo Install the LTS version from https://nodejs.org and run this file again.
  echo.
  pause
  exit /b 1
)

echo.
echo [1/3] Installing build tools. The first run downloads Electron and takes a few minutes...
call npm install
if errorlevel 1 goto :fail

echo.
echo [2/3] Running self-tests...
call npm test
if errorlevel 1 (
  echo.
  echo WARNING: some self-tests failed. The app will still be built. Keep the messages above in case something misbehaves.
)

echo.
echo [3/3] Packaging XboxLink-portable.exe ...
call npm run dist
if errorlevel 1 goto :fail

echo.
echo Done. Double-click release\XboxLink-portable.exe to start XboxLink.
explorer "%~dp0release"
pause
exit /b 0

:fail
echo.
echo The build stopped because of an error ^(see the messages above^).
pause
exit /b 1
