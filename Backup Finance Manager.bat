@echo off
cd /d "%~dp0"
:launch
if not exist "backend\.venv\Scripts\pythonw.exe" goto repair
start "" "backend\.venv\Scripts\pythonw.exe" "backend\launcher.py" Backup
exit /b
:repair
call "Repair Finance Manager.bat"
