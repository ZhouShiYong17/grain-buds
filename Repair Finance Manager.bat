@echo off
cd /d "%~dp0"
set "UV_PYTHON_INSTALL_DIR=%CD%\.runtime\python"
set "UV_CMD=uv"
if exist "tools\uv\uv.exe" set "UV_CMD=tools\uv\uv.exe"
"%UV_CMD%" sync --project backend --locked --python 3.12 || goto fail
cd frontend
call npm.cmd ci || goto fail
call npm.cmd run build || goto fail
cd ..
goto launch
:fail
echo Repair failed. Check your internet connection and retry.
pause
exit /b 1
:launch
if not exist "backend\.venv\Scripts\pythonw.exe" goto fail
start "" "backend\.venv\Scripts\pythonw.exe" "backend\launcher.py" Start
exit /b
