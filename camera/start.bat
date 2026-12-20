@echo off
cd /d "%~dp0"
:loop
python camera.py
echo Dastur to'xtadi. 5 soniyadan keyin qayta ishga tushadi (to'xtatish: Ctrl+C)...
timeout /t 5 >nul
goto loop
