@echo off
chcp 65001 >nul
cd /d "%~dp0"
set "PYW=pythonw"
if defined BAOXIAO_PYTHONW set "PYW=%BAOXIAO_PYTHONW%"
if exist "%PYW%" goto run
where pythonw >nul 2>nul
if not errorlevel 1 (
  set "PYW=pythonw"
  goto run
)
where python >nul 2>nul
if not errorlevel 1 (
  set "PYW=python"
  goto run
)
echo Python 3 was not found. Install Python 3 or use the portable release package.
pause
exit /b 1
:run
start "" "%PYW%" app.py
