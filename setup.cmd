@echo off
setlocal EnableExtensions

set "APPDIR=%~dp0"
set "ROLE=%~1"

if /I not "%ROLE%"=="laptop" if /I not "%ROLE%"=="gfn" (
    echo Error: setup role is missing.
    exit /b 1
)

set "NODE_VERSION=v26.7.0"
set "NODE_FOLDER=node-v26.7.0-win-x64"
set "NODE_URL=https://nodejs.org/dist/v26.7.0/node-v26.7.0-win-x64.zip"

set "NODE_EXE="
set "NODE_DIR="
set "NPM_CMD="
set "HOLESAIL_VERSION=2.4.1"
set "HOLESAIL_CLI=%APPDIR%node_modules\holesail\src\bin\holesail.mjs"
set "DOWNLOADER=%APPDIR%CloudVRDownloader.exe"

call :find_node
if defined NODE_EXE goto node_ready

echo Node.js not found.

if /I "%ROLE%"=="gfn" (
    if not exist "%DOWNLOADER%" (
        echo.
        echo CloudVRDownloader.exe is missing.
        echo.
        echo Build CloudVRDownloader.cs as a .NET Framework 4.8 x64 EXE.
        echo Put CloudVRDownloader.exe next to START.bat and run START.bat again.
        echo.
        exit /b 2
    )

    if exist "%APPDIR%%NODE_FOLDER%" (
        rmdir /s /q "%APPDIR%%NODE_FOLDER%" >nul 2>&1
    )

    echo Downloading portable Node.js through .NET WebClient...
    "%DOWNLOADER%" downloadzip "%NODE_URL%" "%APPDIR%"
    if errorlevel 1 (
        echo Error: portable Node.js download failed.
        exit /b 1
    )

    call :find_node
    if not defined NODE_EXE (
        echo Error: node.exe was not found after download.
        exit /b 1
    )

    goto node_ready
)

echo Downloading portable Node.js...
set "NODE_ZIP=%APPDIR%%NODE_FOLDER%.zip"

where curl.exe >nul 2>&1
if errorlevel 1 (
    echo Error: curl.exe was not found.
    exit /b 1
)

curl.exe -L --fail --retry 3 --connect-timeout 15 -o "%NODE_ZIP%" "%NODE_URL%"
if errorlevel 1 (
    echo Error: Node.js download failed.
    del /q "%NODE_ZIP%" >nul 2>&1
    exit /b 1
)

where tar.exe >nul 2>&1
if errorlevel 1 (
    echo Error: tar.exe was not found.
    del /q "%NODE_ZIP%" >nul 2>&1
    exit /b 1
)

echo Extracting portable Node.js...
tar.exe -xf "%NODE_ZIP%" -C "%APPDIR%"
if errorlevel 1 (
    echo Error: Node.js extraction failed.
    del /q "%NODE_ZIP%" >nul 2>&1
    exit /b 1
)

del /q "%NODE_ZIP%" >nul 2>&1

call :find_node
if not defined NODE_EXE (
    echo Error: node.exe was not found after extraction.
    exit /b 1
)

:node_ready
echo Portable Node.js is ready.
echo %NODE_EXE%

set "NODE_DIR=%NODE_EXE:\node.exe=%"
set "NPM_CMD=%NODE_DIR%\npm.cmd"

if not exist "%NPM_CMD%" (
    echo Error: npm.cmd is missing.
    exit /b 1
)

set "PATH=%NODE_DIR%;%PATH%"

call "%NPM_CMD%" --version >nul 2>&1
if errorlevel 1 (
    echo Error: npm could not be started.
    exit /b 1
)

echo Checking Holesail...

if exist "%HOLESAIL_CLI%" goto holesail_ready

echo Installing Holesail locally...
call "%NPM_CMD%" install --prefix "%APPDIR%" holesail@%HOLESAIL_VERSION% --no-save --no-audit --no-fund --omit=dev --package-lock=false

if errorlevel 1 (
    echo Error: Holesail installation failed.
    exit /b 1
)

if not exist "%HOLESAIL_CLI%" (
    echo Error: Holesail CLI was not found after installation.
    exit /b 1
)

:holesail_ready
echo Holesail is ready.

> "%APPDIR%_runtime.cmd" echo @echo off
>>"%APPDIR%_runtime.cmd" echo set "NODE_EXE=%NODE_EXE%"
>>"%APPDIR%_runtime.cmd" echo set "NODE_DIR=%NODE_DIR%"
>>"%APPDIR%_runtime.cmd" echo set "HOLESAIL_CLI=%HOLESAIL_CLI%"

echo Setup complete.
exit /b 0


:find_node
set "NODE_EXE="

if exist "%APPDIR%%NODE_FOLDER%\node.exe" (
    "%APPDIR%%NODE_FOLDER%\node.exe" -e "process.exit(0)" >nul 2>&1
    if not errorlevel 1 (
        set "NODE_EXE=%APPDIR%%NODE_FOLDER%\node.exe"
        exit /b 0
    )
)

for /d %%D in ("%APPDIR%node-v*-win-x64") do (
    if exist "%%~fD\node.exe" (
        "%%~fD\node.exe" -e "process.exit(0)" >nul 2>&1
        if not errorlevel 1 (
            set "NODE_EXE=%%~fD\node.exe"
            exit /b 0
        )
    )
)

exit /b 0
