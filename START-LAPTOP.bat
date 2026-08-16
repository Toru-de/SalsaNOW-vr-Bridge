@echo off
chcp 65001 >nul
setlocal EnableExtensions
set "APPDIR=%~dp0"
title CloudVR Link - Laptop

echo CloudVR Link
echo Mode: laptop
echo.

call "%APPDIR%setup.cmd" laptop
if errorlevel 1 (
    echo.
    echo Startup failed.
    pause
    exit /b 1
)

call "%APPDIR%_runtime.cmd"

echo.
echo Starting bridge...
echo Status: http://127.0.0.1:32145
echo.
"%NODE_EXE%" "%APPDIR%bridge.js" --role=laptop
echo.
pause
