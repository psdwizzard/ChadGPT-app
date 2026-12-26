@echo off
rem ChadGPT from source on Windows. Use --built for the production UI.
cd /d "%~dp0" || exit /b 1
node -e "process.exit(Number(process.versions.node.split('.')[0]) < 24 ? 1 : 0)" 2>nul || (
  echo Install Node.js 24 or newer: https://nodejs.org
  exit /b 1
)
node -e "const fs=require('node:fs'); process.exit(fs.statSync('node_modules/.package-lock.json',{throwIfNoEntry:false})?.mtimeMs >= fs.statSync('package-lock.json').mtimeMs ? 0 : 1)" || (
  call npm ci || exit /b 1
)
if "%~1"=="--built" (call npm start) else (call npm run dev)
