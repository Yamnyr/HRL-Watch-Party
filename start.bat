@echo off
chcp 65001 >nul
title HRL Watch Party
cd /d "%~dp0"

REM La configuration est dans config.bat (non versionne, contient les secrets)
if not exist config.bat (
  copy /y config.example.bat config.bat >nul
  echo.
  echo  config.bat vient d'etre cree a partir de config.example.bat.
  echo  Ouvre-le, renseigne au minimum MEDIA_DIR, puis relance start.bat.
  echo.
  start "" notepad config.bat
  pause
  exit /b 0
)
call config.bat

if not exist node_modules (
  echo Installation des dependances...
  call npm install
)

if "%DUCKDNS_DOMAIN%"=="" goto local

REM Mode Internet : Node n'ecoute qu'en local, Caddy gere le HTTPS sur les ports 80/443
set BIND=127.0.0.1
set WP_DOMAIN=%DUCKDNS_DOMAIN%.duckdns.org
where caddy >nul 2>nul
if errorlevel 1 (
  echo.
  echo  [ERREUR] Caddy est introuvable. Installe-le avec :  winget install CaddyServer.Caddy
  echo  puis ferme et rouvre cette fenetre.
  echo.
  pause
  exit /b 1
)
taskkill /im caddy.exe /f >nul 2>nul
start "Caddy (HTTPS)" /min caddy run --config "%~dp0Caddyfile" --adapter caddyfile

:local
node server.js
pause
