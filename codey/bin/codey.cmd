@echo off
setlocal DisableDelayedExpansion
node "%~dp0..\windows.mjs" %*
exit /b %errorlevel%
