@echo off
title SWiSH PMO - SWiSH World sign-on deploy
setlocal
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0redeploy-sso.ps1" %*
set "RC=%ERRORLEVEL%"
if not defined SWISH_NOPAUSE pause
exit /b %RC%
