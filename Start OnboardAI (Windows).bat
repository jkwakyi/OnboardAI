@echo off
rem Double-click to start OnboardAI. It runs scripts\start.py, which sets
rem everything up and opens the browser. See docs\INSTALL.md.
title OnboardAI
cd /d "%~dp0"

set "LAUNCHER="
where py >nul 2>nul && set "LAUNCHER=py -3"
if not defined LAUNCHER where python >nul 2>nul && set "LAUNCHER=python"
if not defined LAUNCHER (
  echo Python was not found. Install Python 3.12 from https://www.python.org/downloads/
  echo and tick "Add python.exe to PATH" during installation.
  pause
  exit /b 1
)

%LAUNCHER% scripts\start.py
echo.
pause
