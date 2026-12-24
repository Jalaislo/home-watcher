@echo off
setlocal
cd /d "%~dp0"
where py >nul 2>nul
if not errorlevel 1 goto use_py
where python >nul 2>nul
if not errorlevel 1 goto use_python
echo Python 3 not found. Install Python 3.9+ from https://www.python.org/downloads/
echo (check "Add python.exe to PATH" during setup) and run this file again.
exit /b 1
:use_py
py -3 server.py %*
exit /b %errorlevel%
:use_python
python server.py %*
exit /b %errorlevel%
