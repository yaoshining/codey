@echo off
setlocal DisableDelayedExpansion
node "%~dp0..\windows.mjs" --codey-t3-entry %*
exit /b %errorlevel%
