# HRL Watch Party

Application web auto-hébergée pour regarder des films à plusieurs, en même temps, à distance.

L'hôte choisit un fichier vidéo sur son PC (MKV, MP4…), crée une salle et envoie le lien. Tous les participants voient la même image au même moment. Chacun choisit sa piste audio et ses sous-titres, et un chat avec réactions accompagne la séance.

Aucun service tiers n'est nécessaire : le serveur tourne sur le PC de l'hôte, là où sont les films.

---

## Sommaire

- [Fonctionnalités](#fonctionnalités)
- [Fonctionnement](#fonctionnement)
- [Prérequis](#prérequis)
- [Installation (Windows)](#installation-windows)
- [Configuration](#configuration)
- [Utilisation](#utilisation)
- [Accès depuis Internet](#accès-depuis-internet)
- [Qualité et bande passante](#qualité-et-bande-passante)
- [Films HDR](#films-hdr)
- [Synchronisation et gestion des coupures](#synchronisation-et-gestion-des-coupures)
- [Dépannage](#dépannage)
- [Structure du projet](#structure-du-projet)
- [Limites connues](#limites-connues)
- [Pistes d'évolution](#pistes-dévolution)

---

## Fonctionnalités

**Lecture**
- Lecture des MKV et autres formats courants (MP4, AVI, MOV, WebM, TS, M2TS, WMV) directement dans le navigateur.
- Toutes les pistes audio du fichier sont disponibles : chaque spectateur choisit la sienne (VF, VO, commentaires…).
- Sous-titres texte (SRT, ASS, WebVTT) extraits automatiquement, avec choix de la piste et de la taille d'affichage.
- Trois qualités de flux : Source (sans perte si possible), 1080p et 720p.
- Lecture possible dès les premières secondes converties, sans attendre la fin de la préparation.
- Cache des conversions : relancer un film déjà préparé est instantané.
- Encodage matériel sur GPU AMD, NVIDIA ou Intel.
- Films HDR (HDR10, HLG, Dolby Vision) convertis automatiquement en SDR (tone mapping), pour des couleurs correctes sur tous les écrans.

**Salles**
- Création d'une salle en un clic, invitation par lien.
- Lecture, pause et déplacement synchronisés pour tout le monde (écart typique inférieur à 0,1 seconde).
- Mode de contrôle au choix : tout le monde, ou l'hôte seulement.
- Pause automatique quand un participant charge, reprise automatique quand tout le monde est prêt.
- Changement de film en cours de séance par l'hôte.
- Chat et réactions animées sur la vidéo.
- Indicateurs de connexion de chaque participant (marge chargée, débit estimé), visibles par l'hôte uniquement.

**Interface**
- Thème sombre, icônes Lucide.
- Panneau audio et sous-titres façon plateforme de streaming.
- Responsive : ordinateur, tablette, téléphone en portrait et en paysage.
- Raccourcis clavier.

---

## Fonctionnement

```
PC de l'hôte                                               Navigateurs des participants
 film.mkv --ffmpeg--> HLS : 1 flux vidéo + 1 flux par piste audio --> lecteur hls.js
          \-------->  sous-titres texte convertis en WebVTT      --> pistes <track>
 Serveur Node.js (Express + WebSocket) : salles, synchro, chat  <--> client JavaScript
```

1. **Analyse.** À la création d'une salle, `ffprobe` liste les pistes vidéo, audio et sous-titres du fichier.
2. **Conversion.** `ffmpeg` produit un flux HLS (segments de 4 secondes) :
   - **vidéo** : copiée telle quelle si elle est déjà en H.264 8 bits (qualité Source), sinon ré-encodée en H.264 ;
   - **audio** : chaque piste devient un flux AAC stéréo séparé, que le lecteur peut changer à la volée ;
   - **sous-titres** : chaque piste texte est convertie en fichier WebVTT ;
   - **HDR** : si le film est en HDR, la luminosité et les couleurs sont converties en SDR pendant le ré-encodage (voir [Films HDR](#films-hdr)).
3. **Diffusion.** Les participants téléchargent les segments depuis le serveur via `hls.js`.
4. **Synchronisation.** Un WebSocket relaie les actions (lecture, pause, déplacement) et le serveur garde l'état de référence de chaque salle.

---

## Prérequis

- **Windows 10 ou 11** (le serveur fonctionne aussi sous Linux et macOS, mais les scripts de lancement fournis sont pour Windows).
- **Node.js 18 ou plus récent** : https://nodejs.org (version LTS).
- **ffmpeg** (avec `ffprobe`) dans le PATH.
- **Caddy**, uniquement pour l'accès depuis Internet.

Installation rapide via `winget` (dans un terminal) :

```powershell
winget install OpenJS.NodeJS.LTS
winget install Gyan.FFmpeg
winget install CaddyServer.Caddy
```

Ferme et rouvre le terminal après l'installation, puis vérifie :

```powershell
node -v
ffmpeg -version
caddy version
```

---

## Installation (Windows)

```powershell
git clone https://github.com/Yamnyr/HRL-Watch-Party.git
cd HRL-Watch-Party
npm install
copy config.example.bat config.bat
```

Ouvre ensuite `config.bat` et adapte au minimum `MEDIA_DIR` (le dossier de tes films).

Pour lancer le serveur, double-clique sur `start.bat`, puis ouvre http://localhost:3000.

Si `config.bat` n'existe pas, `start.bat` le crée lui-même à partir de `config.example.bat`, puis te demande de le remplir.

---

## Configuration

Toute la configuration se trouve dans `config.bat`. Ce fichier est exclu du dépôt Git, parce qu'il contient ton mot de passe et ton token DuckDNS.

| Variable | Défaut | Rôle |
|---|---|---|
| `MEDIA_DIR` | `./media` | Dossier contenant les vidéos (sous-dossiers inclus) |
| `ENCODER` | `libx264` | Encodeur vidéo : `h264_amf` (GPU AMD), `h264_nvenc` (GPU NVIDIA), `h264_qsv` (Intel), `libx264` (processeur) |
| `PORT` | `3000` | Port HTTP du serveur Node |
| `HOST_PASSWORD` | vide | Protège la liste des fichiers et la création de salles. Obligatoire si le site est accessible depuis Internet |
| `DUCKDNS_DOMAIN` | vide | Sous-domaine DuckDNS, sans `.duckdns.org`. Active le mode Internet |
| `DUCKDNS_TOKEN` | vide | Token du compte DuckDNS |

Variables avancées, à définir si besoin :

| Variable | Défaut | Rôle |
|---|---|---|
| `CACHE_DIR` | `./cache` | Emplacement des flux convertis. Peut être supprimé à tout moment, serveur arrêté |
| `BIND` | `0.0.0.0` | Interface d'écoute. Passe automatiquement à `127.0.0.1` en mode Internet |
| `TONEMAP` | `auto` | Conversion HDR vers SDR : `auto` (libplacebo, sinon zscale), `libplacebo`, `zscale` ou `none` |
| `FFMPEG_PATH` / `FFPROBE_PATH` | `ffmpeg` / `ffprobe` | Chemins des exécutables s'ils ne sont pas dans le PATH |

---

## Utilisation

**Créer une séance (hôte)**
1. Ouvre http://localhost:3000 (en tant qu'hôte, passe toujours par `localhost` : c'est plus rapide et ça n'utilise pas ta connexion Internet).
2. Choisis un fichier dans la liste, puis une qualité.
3. Entre ton pseudo et clique sur « Créer la salle ».
4. Clique sur « Inviter » pour copier le lien de la salle et envoie-le à tes amis.

**Rejoindre (invité)**
- Ouvre le lien reçu et entre un pseudo. Aucun compte ni mot de passe n'est demandé.

**Pendant la séance**
- Le bouton langues (en bas à droite du lecteur) ouvre le panneau audio et sous-titres. Chaque choix est personnel et mémorisé pour les séances suivantes.
- Le bouton sous-titres active ou coupe rapidement la dernière piste utilisée.
- L'hôte peut changer de film, restreindre le contrôle de la lecture et activer ou couper la pause automatique.

**Raccourcis clavier**

| Touche | Action |
|---|---|
| Espace ou K | Lecture / pause |
| Flèche gauche / droite | Reculer / avancer de 10 secondes |
| C | Activer / couper les sous-titres |
| F | Plein écran |
| M | Couper le son |
| Échap | Fermer le panneau audio et sous-titres |

Sur écran tactile, un premier tap sur la vidéo affiche les contrôles et le suivant met en pause ou relance.

---

## Accès depuis Internet

Le serveur reste sur ton PC. Tes amis s'y connectent directement en HTTPS, via une adresse DuckDNS gratuite et Caddy, qui gère le certificat automatiquement.

```
Amis --https--> box (ports 80 et 443) --> Caddy (HTTPS) --> serveur Node (127.0.0.1:3000)
                      ^
       mon-domaine.duckdns.org, tenu à jour par le serveur toutes les 5 minutes
```

### 1. Créer le domaine DuckDNS

1. Va sur https://www.duckdns.org et connecte-toi (Google, GitHub…).
2. Choisis un sous-domaine, par exemple `hrl-party`, puis clique sur « add domain ».
3. Copie le token affiché en haut de la page.

### 2. Fixer l'IP locale du PC

1. Dans un terminal, lance `ipconfig` et note l'adresse IPv4 de la carte réseau utilisée (par exemple `192.168.1.20`).
2. Dans l'interface de la box, crée un bail DHCP statique qui associe ce PC à cette adresse.

### 3. Rediriger les ports sur la box

Crée deux règles, toutes deux en TCP et vers l'IP du PC :

| Service | Port externe | Port interne | Protocole | Appareil |
|---|---|---|---|---|
| HTTP | 80 | 80 | TCP | IP du PC |
| HTTPS | 443 | 443 | TCP | IP du PC |

Le port 80 sert à obtenir le certificat HTTPS, le port 443 sert au site.

Emplacement du menu selon la box :

| Box | Menu |
|---|---|
| Livebox (192.168.1.1) | Paramètres avancés > Réseau > NAT/PAT |
| Freebox (mafreebox.freebox.fr) | Paramètres de la Freebox > Gestion des ports |
| Box SFR (192.168.1.1) | Réseau v4 > NAT |
| Bbox (mabbox.bytel.fr) | Services de la box > Redirection de ports |

### 4. Autoriser le trafic dans le pare-feu Windows

Dans PowerShell, ouvert en administrateur :

```powershell
New-NetFirewallRule -DisplayName "HRL Watch Party (Caddy)" -Direction Inbound -Protocol TCP -LocalPort 80,443 -Action Allow -Profile Any
```

### 5. Remplir la configuration et lancer

Dans `config.bat` :

```bat
set HOST_PASSWORD=un-mot-de-passe-solide
set DUCKDNS_DOMAIN=hrl-party
set DUCKDNS_TOKEN=le-token-duckdns
```

Lance ensuite `start.bat`. Une seconde fenêtre « Caddy (HTTPS) » s'ouvre. Au premier lancement, attends-y la ligne `certificate obtained successfully`.

### 6. Tester

Depuis un téléphone en 4G, wifi coupé, ouvre `https://hrl-party.duckdns.org`.

### À éviter

- **Cloudflare Tunnel** : les conditions de l'offre gratuite interdisent de diffuser de la vidéo hébergée hors de Cloudflare.
- **Tailscale Funnel** : sa bande passante est bridée et ne peut pas être réglée.
- **Hébergeurs gratuits** (Render, Railway, Vercel…) : ils n'ont pas de GPU, effacent le disque à chaque redémarrage, mettent le serveur en veille et limitent la bande passante.

---

## Qualité et bande passante

Chaque participant télécharge le flux depuis la connexion de l'hôte. Il faut donc multiplier le débit par le nombre d'invités.

| Qualité | Vidéo | Débit par participant |
|---|---|---|
| Source | Copie sans perte si la vidéo est en H.264 8 bits, sinon ré-encodage très haute qualité | 5 à 40 Mb/s selon le fichier |
| 1080p | Ré-encodage, 1080 lignes maximum | environ 8 Mb/s |
| 720p | Ré-encodage, 720 lignes maximum | environ 4 Mb/s |

Recommandations :
- Avec la fibre, la qualité Source passe bien pour quelques invités, sauf avec les remux Blu-ray, qui sont très lourds.
- En cas de doute, choisis 1080p.
- Branche le PC hôte en Ethernet plutôt qu'en wifi.
- Crée la salle quelques minutes avant la séance si le film doit être ré-encodé. Pendant la conversion, on ne peut pas aller plus loin que la partie déjà prête (la zone claire de la barre de progression).

---

## Films HDR

Un film HDR (HDR10, HLG, Dolby Vision) ne code pas la lumière comme un film classique : il utilise une autre courbe de luminosité (PQ ou HLG au lieu du gamma BT.709), une palette de couleurs plus large (BT.2020) et 10 bits par composante. Lu tel quel comme du SDR, il donne une image grise, peu contrastée, aux couleurs délavées.

Le serveur repère les films HDR à l'analyse et applique automatiquement un **tone mapping** pendant le ré-encodage :

1. la luminosité est convertie en valeurs linéaires ;
2. les hautes lumières sont compressées dans la plage SDR sans écraser les détails ;
3. la palette BT.2020 est convertie en BT.709 ;
4. la sortie est étiquetée BT.709, pour que tous les navigateurs l'affichent de la même façon.

Deux filtres ffmpeg peuvent le faire. Le serveur teste au premier film HDR lequel fonctionne sur la machine :

| Filtre | Où il tourne | Qualité |
|---|---|---|
| `libplacebo` | GPU (Vulkan) | La meilleure, avec une courbe adaptée à chaque scène et la lecture des métadonnées Dolby Vision |
| `zscale` + `tonemap` | Processeur | Très bonne, courbe Hable. Plus lent, mais suffisant en 1080p |

Le filtre retenu s'affiche au démarrage dans la fenêtre du serveur, et le titre de la salle indique par exemple « HDR10 → SDR ».

Pour savoir si un fichier est HDR :

```powershell
ffprobe -v error -select_streams v:0 -show_entries stream=pix_fmt,color_transfer,color_primaries -of default=nw=1 "chemin\du\film.mkv"
```

`color_transfer=smpte2084` indique du HDR10 ou du Dolby Vision, et `arib-std-b67` du HLG.

Pour voir quels filtres ton ffmpeg propose :

```powershell
ffmpeg -hide_banner -filters | findstr "placebo tonemap zscale"
```

---

## Synchronisation et gestion des coupures

- **Horloge.** Le serveur garde l'état de référence de chaque salle (lecture ou pause, position, horodatage). Chaque client mesure le décalage entre son horloge et celle du serveur.
- **Petits écarts** (moins de 4 secondes) : le lecteur accélère ou ralentit légèrement, jusqu'à 25 %, sans recharger la vidéo.
- **Grands écarts** : le lecteur se recale directement.
- **Pause automatique.** Si un participant charge, la salle se met en pause. Elle ne repart que lorsque chacun a au moins 8 secondes de vidéo d'avance, ou après 25 secondes d'attente.
- **Connexion trop lente.** Un participant qui provoque 3 pauses en 3 minutes n'est plus attendu pendant 5 minutes : il rattrape de son côté. L'hôte en est averti.
- **Tampon.** Le lecteur garde jusqu'à 60 secondes ou 300 Mo de vidéo d'avance.

---

## Dépannage

| Symptôme | Cause probable et solution |
|---|---|
| `Impossible de lancer ffprobe` | ffmpeg n'est pas installé ou pas dans le PATH. Installe-le (`winget install Gyan.FFmpeg`) et rouvre le terminal |
| `Caddy est introuvable` au lancement | Installe Caddy (`winget install CaddyServer.Caddy`) et rouvre la fenêtre |
| Caddy affiche `Timeout during connect (likely firewall problem)` | Le port 80 n'est pas joignable : vérifie que la redirection pointe vers la bonne IP (celle de `ipconfig`), le pare-feu Windows et le pare-feu de la box (niveau « Moyen » sur Livebox) |
| Le site marche en 4G mais pas depuis chez toi | Ta box ne sait pas renvoyer vers ton PC une connexion faite depuis ton propre réseau. Chez toi, utilise http://localhost:3000 |
| Rien ne répond depuis l'extérieur | Compare l'IP WAN de la box avec celle de https://ifconfig.me. Si elles diffèrent, la box partage son IPv4 avec d'autres abonnés : demande une IPv4 dédiée à ton opérateur |
| `[duckdns] échec de la mise à jour` | Le domaine ou le token dans `config.bat` est incorrect |
| La lecture bloque souvent pour tout le monde | Débit de l'hôte insuffisant : passe en 1080p ou 720p, branche le PC en Ethernet, et regarde les indicateurs de connexion dans la liste des spectateurs |
| Un sous-titre est grisé « Format image, non supporté » | Sous-titres PGS ou VobSub (issus de Blu-ray ou de DVD), non pris en charge |
| Film HDR toujours gris ou terne | Regarde la ligne « Tone mapping HDR -> SDR » dans la fenêtre du serveur. Si elle indique « indisponible », installe une version complète de ffmpeg (`winget install Gyan.FFmpeg`). Si le film avait été préparé avant la correction, supprime le dossier `cache` pour forcer une nouvelle conversion |
| Erreur dans la fenêtre du serveur avec `h264_amf` | Pilote GPU trop ancien ou ffmpeg sans AMF : mets `ENCODER=libx264` dans `config.bat` |

---

## Structure du projet

```
HRL-Watch-Party/
  server.js             Serveur HTTP + WebSocket : salles, synchronisation, chat, API, DuckDNS
  lib/media.js          Analyse ffprobe, conversion HLS ffmpeg, extraction des sous-titres, cache
  public/
    index.html          Page d'accueil : choix du fichier et de la qualité, création de salle
    room.html           Page de salle : lecteur, spectateurs, chat
    home.js             Logique de la page d'accueil
    room.js             Lecteur, synchronisation, pistes audio et sous-titres, chat
    common.js           Utilitaires partagés (icônes, notifications, API)
    style.css           Styles, responsive
    vendor/lucide.min.js  Icônes Lucide
  Caddyfile             Reverse proxy HTTPS pour l'accès depuis Internet
  start.bat             Script de lancement Windows
  config.example.bat    Modèle de configuration (à copier en config.bat)
  media/                Dossier vidéo par défaut (non versionné)
  cache/                Flux convertis (non versionné)
```

**Technologies :** Node.js, Express, ws, ffmpeg, hls.js, Lucide, Caddy, DuckDNS.

---

## Limites connues

- **Dolby Vision profil 5** (sans couche HDR10, fréquent sur les sorties web) : couleurs correctes seulement avec libplacebo. Avec zscale, l'image peut tirer vers le vert ou le violet.
- **Pas de HDR natif :** les films HDR sont toujours convertis en SDR, même pour les spectateurs qui ont un écran HDR.
- **Sous-titres ASS :** leur mise en forme (polices, positions, karaoké) est simplifiée en WebVTT.
- **Sous-titres image** (PGS, VobSub) : non pris en charge.
- **Salles en mémoire :** si le serveur redémarre, il faut recréer la salle. Le cache des conversions est conservé.
- **PC de l'hôte :** il doit rester allumé pendant toute la séance.

---

## Pistes d'évolution

- **Qualité adaptative :** plusieurs qualités préparées en parallèle, avec bascule automatique selon la connexion de chaque participant.
- **Démarrage différé :** option « ne pas lancer la lecture avant d'avoir X minutes de conversion d'avance ».
- **Sous-titres :** prise en charge des sous-titres image (incrustation) et décalage réglable par spectateur.
- **HDR natif :** flux HDR optionnel pour les spectateurs équipés d'un écran et d'un navigateur compatibles.
