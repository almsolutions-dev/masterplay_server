@echo off
REM MasterPlayServer (Windows). Requer Node.js 18 ou mais novo: https://nodejs.org
cd /d "%~dp0"
where node >nul 2>nul || (echo Instale o Node.js 18+ em https://nodejs.org & pause & exit /b 1)
if not exist public\index.html node scripts\copy-pwa.js
node src\server.js
pause
