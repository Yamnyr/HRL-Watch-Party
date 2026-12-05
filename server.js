// WatchParty — serveur de visionnage synchronisé auto-hébergé
const path = require('path');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { WebSocketServer } = require('ws');
const { MediaManager, PROFILES, ENCODER } = require('./lib/media');

const PORT = parseInt(process.env.PORT, 10) || 3000;
const MEDIA_DIR = path.resolve(process.env.MEDIA_DIR || path.join(__dirname, 'media'));
const CACHE_DIR = path.resolve(process.env.CACHE_DIR || path.join(__dirname, 'cache'));
const HOST_PASSWORD = process.env.HOST_PASSWORD || '';
const BIND = process.env.BIND || '0.0.0.0';
const DUCKDNS_DOMAIN = (process.env.DUCKDNS_DOMAIN || '').replace(/\.duckdns\.org$/i, '').trim();
const DUCKDNS_TOKEN = (process.env.DUCKDNS_TOKEN || '').trim();
const VIDEO_EXT = new Set(['.mkv', '.mp4', '.m4v', '.avi', '.mov', '.webm', '.ts', '.m2ts', '.wmv']);

fs.mkdirSync(MEDIA_DIR, { recursive: true });
const media = new MediaManager(CACHE_DIR);
const rooms = new Map();

const app = express();
app.use(express.json());

const id = (n) => crypto.randomBytes(n).toString('base64url');
const roomCode = () => {
  const abc = 'abcdefghjkmnpqrstuvwxyz23456789';
  let s;
  do { s = Array.from(crypto.randomBytes(6), (b) => abc[b % abc.length]).join(''); } while (rooms.has(s));
  return s;
};

function hostAuth(req, res, next) {
  if (!HOST_PASSWORD || req.get('x-host-password') === HOST_PASSWORD) return next();
  res.status(401).json({ error: 'Mot de passe hôte requis' });
}

function resolveMedia(rel) {
  if (typeof rel !== 'string' || !rel) return null;
  const full = path.resolve(MEDIA_DIR, rel);
  if (full !== MEDIA_DIR && !full.startsWith(MEDIA_DIR + path.sep)) return null;
  if (!VIDEO_EXT.has(path.extname(full).toLowerCase())) return null;
  try { if (!fs.statSync(full).isFile()) return null; } catch { return null; }
  return full;
}

function listFiles(dir = MEDIA_DIR, depth = 0, out = []) {
  if (depth > 5 || out.length > 5000) return out;
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) listFiles(full, depth + 1, out);
    else if (VIDEO_EXT.has(path.extname(e.name).toLowerCase())) {
      let size = 0;
      try { size = fs.statSync(full).size; } catch {}
      out.push({ path: path.relative(MEDIA_DIR, full).split(path.sep).join('/'), name: e.name, size });
    }
  }
  return out;
}

// ---------- Salles ----------
function createRoom() {
  const room = {
    id: roomCode(),
    hostKey: id(18),
    job: null,
    state: { playing: false, pos: 0, at: Date.now() },
    controlMode: 'everyone', // everyone | host
    autoWait: true,
    autoPaused: false,
    members: new Map(),
    chat: [],
    emptySince: Date.now(),
  };
  rooms.set(room.id, room);
  return room;
}

function curPos(room) {
  const s = room.state;
  let p = s.playing ? s.pos + (Date.now() - s.at) / 1000 : s.pos;
  if (room.job && room.job.duration) p = Math.min(p, room.job.duration);
  return Math.max(0, p);
}

function setMedia(room, file, profile) {
  const old = room.job;
  room.job = media.acquire(file, profile);
  if (old) media.release(old.key);
  room.state = { playing: false, pos: 0, at: Date.now() };
  room.autoPaused = false;
}

function send(ws, msg) {
  if (ws.readyState === 1) ws.send(JSON.stringify(msg));
}
function broadcast(room, msg) {
  const data = JSON.stringify(msg);
  for (const m of room.members.values()) if (m.ws.readyState === 1) m.ws.send(data);
}
// Les détails de connexion (marge chargée, débit, invité lent) ne sont envoyés qu'aux hôtes
function membersPayload(room, forHost = false) {
  return [...room.members.values()].map((m) => ({
    id: m.id, name: m.name, isHost: m.isHost, status: m.status,
    ...(forHost ? { ahead: m.ahead, bw: m.bw, exempt: isExempt(m) } : {}),
  }));
}
function broadcastMembers(room) {
  let pub = null, priv = null;
  for (const m of room.members.values()) {
    if (m.isHost) send(m.ws, { type: 'members', members: (priv = priv || membersPayload(room, true)) });
    else send(m.ws, { type: 'members', members: (pub = pub || membersPayload(room)) });
  }
}
function notifyHosts(room, text) {
  for (const m of room.members.values()) if (m.isHost) send(m.ws, { type: 'chat', entry: { system: true, text, t: Date.now() } });
}
// Un spectateur qui provoque trop de pauses auto n'est plus attendu pendant un moment :
// il rattrape seul au lieu de bloquer toute la salle en boucle.
const SLOW_WINDOW = 3 * 60e3, SLOW_MAX = 3, SLOW_EXEMPT = 5 * 60e3;
const isExempt = (m) => !!m.exemptUntil && m.exemptUntil > Date.now();
function pushChat(room, entry) {
  room.chat.push(entry);
  if (room.chat.length > 100) room.chat.shift();
  broadcast(room, { type: 'chat', entry });
}
function system(room, text) {
  pushChat(room, { system: true, text, t: Date.now() });
}
function sendState(room, action, by) {
  broadcast(room, { type: 'state', state: room.state, action, by, t: Date.now() });
}

// Pause automatique quand quelqu'un charge, reprise quand tout le monde est prêt
function evaluateWait(room) {
  if (!room.autoWait || !room.job || !room.job.ready) return;
  const busy = [...room.members.values()].filter((m) => m.status === 'buffering' && !isExempt(m));
  if (room.state.playing && busy.length) {
    room.state = { playing: false, pos: curPos(room), at: Date.now() };
    room.autoPaused = true;
    sendState(room, 'autopause', busy.map((m) => m.name).join(', '));
    const now = Date.now();
    for (const m of busy) {
      m.stalls = (m.stalls || []).filter((t) => now - t < SLOW_WINDOW);
      m.stalls.push(now);
      if (m.stalls.length >= SLOW_MAX && room.members.size > 1) {
        m.exemptUntil = now + SLOW_EXEMPT;
        m.stalls = [];
        notifyHosts(room, `La connexion de ${m.name} a du mal : la salle ne l'attend plus pendant 5 min, il rattrape de son côté.`);
        broadcastMembers(room);
      }
    }
  } else if (room.autoPaused && !room.state.playing && !busy.length) {
    room.state = { playing: true, pos: room.state.pos, at: Date.now() };
    room.autoPaused = false;
    sendState(room, 'autoresume');
  }
}

media.on('update', (job) => {
  const payload = { type: 'job', job: job.public() };
  for (const room of rooms.values()) {
    if (room.job === job) {
      broadcast(room, payload);
      if (job.ready) evaluateWait(room);
    }
  }
});

// Diffusion groupée des stats de connexion (toutes les 3 s au plus)
setInterval(() => {
  for (const room of rooms.values()) {
    if (room.statsDirty && room.members.size) {
      room.statsDirty = false;
      broadcastMembers(room);
    }
  }
}, 3000);

// Nettoyage des salles vides depuis plus de 6 h
setInterval(() => {
  for (const room of rooms.values()) {
    if (room.members.size === 0 && Date.now() - room.emptySince > 6 * 3600e3) {
      if (room.job) media.release(room.job.key);
      rooms.delete(room.id);
    }
  }
}, 10 * 60e3);

// ---------- API HTTP ----------
app.get('/api/config', (req, res) => {
  res.json({
    needPassword: !!HOST_PASSWORD,
    encoder: ENCODER,
    profiles: Object.entries(PROFILES).map(([k, p]) => ({ id: k, label: p.label, desc: p.desc })),
  });
});

app.get('/api/files', hostAuth, (req, res) => {
  const files = listFiles().sort((a, b) => a.path.localeCompare(b.path, 'fr', { numeric: true }));
  res.json({ mediaDir: MEDIA_DIR, files });
});

app.post('/api/rooms', hostAuth, (req, res) => {
  const { file, profile } = req.body || {};
  const full = resolveMedia(file);
  if (!full) return res.status(400).json({ error: 'Fichier introuvable' });
  const room = createRoom();
  setMedia(room, full, profile);
  res.json({ id: room.id, hostKey: room.hostKey });
});

app.get('/api/rooms/:id', (req, res) => {
  const room = rooms.get(req.params.id);
  if (!room) return res.status(404).json({ error: 'Salle introuvable' });
  res.json({ id: room.id, members: room.members.size, job: room.job && room.job.public() });
});

// Fichiers HLS / sous-titres générés
app.use('/hls', express.static(CACHE_DIR, {
  setHeaders(res, p) {
    if (p.endsWith('.m3u8')) {
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    } else if (p.endsWith('.vtt')) {
      res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
    } else {
      res.setHeader('Cache-Control', 'public, max-age=86400');
    }
  },
}));

app.use('/vendor/hls', express.static(path.join(__dirname, 'node_modules', 'hls.js', 'dist')));
app.use(express.static(path.join(__dirname, 'public')));
app.get('/r/:id', (req, res) => res.sendFile(path.join(__dirname, 'public', 'room.html')));

// ---------- WebSocket ----------
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 64 * 1024 });

wss.on('connection', (ws) => {
  let room = null;
  let me = null;
  ws.isAlive = true;
  ws.on('pong', () => (ws.isAlive = true));

  ws.on('message', (raw) => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m.type !== 'string') return;

    if (m.type === 'ping') return send(ws, { type: 'pong', c: m.c, s: Date.now() });

    if (m.type === 'join') {
      if (room) return;
      room = rooms.get(String(m.roomId || ''));
      if (!room) return send(ws, { type: 'error', fatal: true, error: "Cette salle n'existe pas (ou le serveur a redémarré)." });
      me = {
        id: id(6),
        name: String(m.name || 'Invité').trim().slice(0, 24) || 'Invité',
        isHost: !!m.hostKey && m.hostKey === room.hostKey,
        status: 'preparing',
        ws,
      };
      room.members.set(me.id, me);
      send(ws, {
        type: 'welcome',
        you: { id: me.id, isHost: me.isHost },
        room: { id: room.id, controlMode: room.controlMode, autoWait: room.autoWait, autoPaused: room.autoPaused, chat: room.chat },
        members: membersPayload(room, me.isHost),
        state: room.state,
        job: room.job && room.job.public(),
        t: Date.now(),
      });
      broadcastMembers(room);
      system(room, `${me.name} a rejoint la salle`);
      return;
    }

    if (!room || !me) return;
    const canControl = me.isHost || room.controlMode === 'everyone';
    const dur = (room.job && room.job.duration) || Infinity;
    const clamp = (p) => Math.max(0, Math.min(Number(p) || 0, dur));

    switch (m.type) {
      case 'play':
        if (!canControl || !room.job || !room.job.ready) return;
        room.state = { playing: true, pos: clamp(m.pos ?? curPos(room)), at: Date.now() };
        room.autoPaused = false;
        sendState(room, 'play', me.name);
        break;
      case 'pause':
        if (!canControl) return;
        room.state = { playing: false, pos: clamp(m.pos ?? curPos(room)), at: Date.now() };
        room.autoPaused = false;
        sendState(room, 'pause', me.name);
        break;
      case 'seek':
        if (!canControl) return;
        room.state = { playing: room.state.playing, pos: clamp(m.pos), at: Date.now() };
        sendState(room, 'seek', me.name);
        break;
      case 'ended':
        if (room.state.playing && curPos(room) >= dur - 2) {
          room.state = { playing: false, pos: dur, at: Date.now() };
          sendState(room, 'ended');
        }
        break;
      case 'status':
        if (!['ready', 'buffering', 'preparing'].includes(m.status) || me.status === m.status) return;
        me.status = m.status;
        broadcastMembers(room);
        evaluateWait(room);
        break;
      case 'stats': {
        const ahead = Number(m.ahead), bw = Number(m.bw);
        me.ahead = Number.isFinite(ahead) ? Math.max(0, Math.min(999, Math.round(ahead))) : undefined;
        me.bw = Number.isFinite(bw) && bw > 0 ? Math.min(2e9, Math.round(bw)) : 0;
        room.statsDirty = true;
        break;
      }
      case 'chat': {
        const text = String(m.text || '').trim().slice(0, 500);
        if (text) pushChat(room, { from: me.name, fromId: me.id, text, t: Date.now() });
        break;
      }
      case 'reaction': {
        const emoji = String(m.emoji || '').slice(0, 8);
        if (emoji) broadcast(room, { type: 'reaction', emoji, from: me.name });
        break;
      }
      case 'settings':
        if (!me.isHost) return;
        if (['everyone', 'host'].includes(m.controlMode)) room.controlMode = m.controlMode;
        if (typeof m.autoWait === 'boolean') room.autoWait = m.autoWait;
        broadcast(room, { type: 'settings', controlMode: room.controlMode, autoWait: room.autoWait });
        if (!room.autoWait) room.autoPaused = false;
        break;
      case 'load': {
        if (!me.isHost) return;
        if (HOST_PASSWORD && m.password !== HOST_PASSWORD) return send(ws, { type: 'error', error: 'Mot de passe hôte invalide' });
        const full = resolveMedia(m.file);
        if (!full) return send(ws, { type: 'error', error: 'Fichier introuvable' });
        setMedia(room, full, m.profile);
        broadcast(room, { type: 'job', job: room.job.public() });
        sendState(room, 'load', me.name);
        system(room, `${me.name} a lancé « ${path.parse(full).name} »`);
        break;
      }
    }
  });

  ws.on('close', () => {
    if (!room || !me) return;
    room.members.delete(me.id);
    if (room.members.size === 0) {
      room.emptySince = Date.now();
      if (room.state.playing) room.state = { playing: false, pos: curPos(room), at: Date.now() };
    }
    broadcastMembers(room);
    system(room, `${me.name} est parti`);
    evaluateWait(room);
  });
});

// Détection des connexions mortes
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch {}
  }
}, 15000);

// Mise à jour de l'adresse DuckDNS (ton IP publique peut changer)
async function updateDuckDns() {
  try {
    const url = `https://www.duckdns.org/update?domains=${encodeURIComponent(DUCKDNS_DOMAIN)}&token=${encodeURIComponent(DUCKDNS_TOKEN)}&ip=`;
    const txt = (await (await fetch(url)).text()).trim();
    if (txt.startsWith('OK')) console.log(`[duckdns] ${DUCKDNS_DOMAIN}.duckdns.org pointe vers ton IP publique`);
    else console.warn(`[duckdns] échec de la mise à jour (réponse : ${txt}). Vérifie le domaine et le token.`);
  } catch (e) {
    console.warn(`[duckdns] impossible de joindre duckdns.org : ${e.message}`);
  }
}
if (DUCKDNS_DOMAIN && DUCKDNS_TOKEN) {
  updateDuckDns();
  setInterval(updateDuckDns, 5 * 60e3);
}

server.listen(PORT, BIND, () => {
  console.log(`\n  WatchParty prêt sur http://localhost:${PORT}`);
  if (DUCKDNS_DOMAIN) console.log(`  Adresse publique : https://${DUCKDNS_DOMAIN}.duckdns.org`);
  if (DUCKDNS_DOMAIN && !HOST_PASSWORD) console.warn('  ATTENTION : serveur exposé sur Internet sans HOST_PASSWORD. Définis-en un dans start.bat.');
  console.log(`  Dossier des vidéos : ${MEDIA_DIR}`);
  console.log(`  Encodeur vidéo : ${ENCODER}${HOST_PASSWORD ? ' (mot de passe hôte actif)' : ''}\n`);
});

const shutdown = () => { media.killAll(); process.exit(0); };
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
