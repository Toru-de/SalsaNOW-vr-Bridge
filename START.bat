@echo off
chcp 65001 >nul
setlocal EnableExtensions
set "APPDIR=%~dp0"

title CloudVR Link

echo CloudVR Link
echo.

set "ROLE=laptop"
if exist "I:\Apps\SalsaNOW\" set "ROLE=gfn"
if /I "%APPDIR:~0,2%"=="I:" set "ROLE=gfn"

echo Mode: %ROLE%
echo.

call "%APPDIR%setup.cmd" %ROLE%
set "SETUP_RC=%ERRORLEVEL%"

if "%SETUP_RC%"=="2" (
    echo.
    echo CloudVRDownloader.exe must be built once and placed next to START.bat.
    echo Source: CloudVRDownloader.cs
    echo.
    pause
    exit /b 2
)

if not "%SETUP_RC%"=="0" (
    echo.
    echo Startup failed.
    echo.
    pause
    exit /b 1
)

call "%APPDIR%_runtime.cmd"

echo.
echo Starting bridge...
echo Status: http://127.0.0.1:32145
echo.

"%NODE_EXE%" "%APPDIR%bridge.js" --role=%ROLE%

echo.
pause
