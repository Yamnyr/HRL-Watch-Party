@echo off
REM ====== Configuration de HRL Watch Party ======
REM Copie ce fichier en "config.bat" et remplis-le.
REM config.bat est exclu de Git : il contient tes secrets.

REM Dossier contenant tes films (sous-dossiers inclus)
set MEDIA_DIR=D:\Films

REM Encodeur video : h264_amf (GPU AMD), h264_nvenc (NVIDIA), h264_qsv (Intel), libx264 (CPU)
set ENCODER=libx264

set PORT=3000

REM Mot de passe pour creer des salles. OBLIGATOIRE si le site est accessible depuis Internet.
set HOST_PASSWORD=

REM --- Acces depuis Internet (laisser vide pour un usage local uniquement) ---
REM Sous-domaine DuckDNS, sans ".duckdns.org" (ex : hrl-party)
set DUCKDNS_DOMAIN=
REM Token affiche en haut de https://www.duckdns.org une fois connecte
set DUCKDNS_TOKEN=
