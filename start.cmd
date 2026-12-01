@echo off
rem Double-click to start Nova. Installs dependencies on first run, then opens your browser.
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js 22.13 or newer is required: https://nodejs.org & pause & exit /b 1)
if not exist node_modules\@mlc-ai\web-llm (
  echo Installing Nova's 4 small dependencies...
  call npm install --omit=dev --no-fund --no-audit || (pause & exit /b 1)
)
node server.mjs --open
pause
