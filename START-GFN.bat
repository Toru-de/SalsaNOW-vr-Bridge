@echo off
chcp 65001 >nul
setlocal EnableExtensions
set "APPDIR=%~dp0"
title CloudVR Link - GFN

echo CloudVR Link
echo Mode: gfn
echo.

call "%APPDIR%setup.cmd" gfn
set "SETUP_RC=%ERRORLEVEL%"

if "%SETUP_RC%"=="2" (
    echo.
    echo Build CloudVRDownloader.exe from CloudVRDownloader.cs,
    echo put it next to START.bat, and run again.
    echo.
    pause
    exit /b 2
)

if not "%SETUP_RC%"=="0" (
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
"%NODE_EXE%" "%APPDIR%bridge.js" --role=gfn
echo.
pause
