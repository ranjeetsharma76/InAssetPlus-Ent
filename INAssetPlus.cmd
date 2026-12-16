@echo off
rem AssetPlus Enterprise installer launcher: asks for Administrator rights, then runs INAssetPlus.ps1.
rem Usage: INAssetPlus.cmd [same options as INAssetPlus.ps1, e.g. -HostName assetplus.corp.local]
setlocal
cd /d "%~dp0"

net session >nul 2>&1
if %errorlevel% neq 0 (
    echo Requesting Administrator rights...
    powershell.exe -NoProfile -Command "Start-Process -FilePath '%~f0' -ArgumentList '%*' -Verb RunAs"
    exit /b
)

rem Files copied from another computer or extracted from a downloaded zip are marked as blocked.
powershell.exe -NoProfile -Command "Get-ChildItem -LiteralPath '%~dp0' -Recurse -File | Unblock-File"

rem 1) Prerequisites: IIS, Node.js, URL Rewrite, ARR (uses .\prerequisites if present, otherwise downloads)
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Install-Prerequisites.ps1"
set RESULT=%errorlevel%
if %RESULT%==3010 (
    echo.
    echo Restart the server, then run INAssetPlus.cmd again to finish the installation.
    pause
    exit /b 3010
)
if not %RESULT%==0 (
    pause
    exit /b %RESULT%
)

rem 2) AssetPlus (a new PowerShell process so it sees the updated PATH)
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0INAssetPlus.ps1" %*
set RESULT=%errorlevel%
echo.
pause
exit /b %RESULT%
