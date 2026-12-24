@echo off
setlocal DisableDelayedExpansion
set "ELECTRON_RUN_AS_NODE=1"
set "DSH_EXE=%~dp0..\..\..\..\DeepSeekHarness.exe"
if not exist "%DSH_EXE%" set "DSH_EXE=%~dp0..\..\..\..\DeepSeek Harness.exe"
if exist "%~dp0..\..\..\app\dsh\node_modules\@deepseek-ai\dsh-desktop-host\lib\cli.js" (
  "%DSH_EXE%" --expose-internals "%~dp0..\..\..\app\dsh\node_modules\@deepseek-ai\dsh-desktop-host\lib\cli.js" %*
) else (
  "%DSH_EXE%" --expose-internals "%~dp0..\..\..\app.asar\dsh\node_modules\@deepseek-ai\dsh-desktop-host\lib\cli.js" %*
)
exit /b %errorlevel%
