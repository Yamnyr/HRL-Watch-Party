// Gestion des médias : analyse (ffprobe) + conversion à la volée en HLS
// (vidéo + une rendition audio par piste) + extraction des sous-titres texte en WebVTT.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const EventEmitter = require('events');

const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const FFPROBE = process.env.FFPROBE_PATH || 'ffprobe';
const ENCODER = process.env.ENCODER || 'libx264'; // libx264 | h264_amf | h264_nvenc | h264_qsv
const SEG = 4; // durée cible d'un segment HLS (s)
const TONEMAP = (process.env.TONEMAP || 'auto').toLowerCase(); // auto | libplacebo | zscale | none
const CACHE_VERSION = 'v2'; // à changer quand la conversion change, pour ne pas réutiliser d'anciens flux
const TEXT_SUBS = new Set(['subrip', 'srt', 'ass', 'ssa', 'webvtt', 'mov_text', 'text']);

const PROFILES = {
  source: {
    label: 'Source',
    desc: "Qualité d'origine : copie sans perte si la vidéo est en H.264, sinon ré-encodage très haute qualité. Demande beaucoup d'upload.",
    height: null, crf: 18, bitrate: '16M', maxrate: '25M', bufsize: '50M',
  },
  '1080p': {
    label: '1080p',
    desc: 'Excellent compromis, ~8 Mb/s par spectateur.',
    height: 1080, crf: 20, bitrate: '7M', maxrate: '9M', bufsize: '18M',
  },
  '720p': {
    label: '720p',
    desc: 'Pour les connexions modestes, ~4 Mb/s par spectateur.',
    height: 720, crf: 21, bitrate: '3500k', maxrate: '4500k', bufsize: '9M',
  },
};

function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { windowsHide: true, ...opts });
    let stdout = '', stderr = '';
    p.stdout.on('data', (d) => (stdout += d));
    p.stderr.on('data', (d) => (stderr += d));
    p.on('error', reject);
    p.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

const tag = (s, k) => (s.tags && (s.tags[k] || s.tags[k.toUpperCase()])) || '';

async function probe(file) {
  let res;
  try {
    res = await run(FFPROBE, ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file]);
  } catch (e) {
    throw new Error(`Impossible de lancer ffprobe (${FFPROBE}). Est-il installé et dans le PATH ?`);
  }
  if (res.code !== 0) throw new Error('ffprobe : ' + res.stderr.trim().slice(-300));
  const j = JSON.parse(res.stdout);
  const streams = j.streams || [];
  const v = streams.find((s) => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic));
  if (!v) throw new Error('Aucune piste vidéo trouvée dans ce fichier');

  const audio = streams
    .filter((s) => s.codec_type === 'audio')
    .map((s, n) => ({
      n,
      index: s.index,
      codec: s.codec_name,
      channels: s.channels || 2,
      lang: tag(s, 'language') || 'und',
      title: tag(s, 'title'),
      default: !!(s.disposition && s.disposition.default),
    }));

  const subs = streams
    .filter((s) => s.codec_type === 'subtitle')
    .map((s, n) => ({
      n,
      index: s.index,
      codec: s.codec_name,
      lang: tag(s, 'language') || 'und',
      title: tag(s, 'title'),
      default: !!(s.disposition && s.disposition.default),
      forced: !!(s.disposition && s.disposition.forced),
      supported: TEXT_SUBS.has(s.codec_name),
      file: `sub_${n}.vtt`,
      ready: false,
    }));

  return {
    duration: parseFloat(j.format && j.format.duration) || parseFloat(v.duration) || 0,
    title: (j.format && j.format.tags && (j.format.tags.title || j.format.tags.TITLE)) || '',
    video: {
      index: v.index,
      codec: v.codec_name,
      width: v.width,
      height: v.height,
      pix_fmt: v.pix_fmt,
      ...colorInfo(v),
    },
    audio,
    subs,
  };
}

// ---------- HDR ----------
// HDR10 / Dolby Vision : courbe PQ (smpte2084). HLG : arib-std-b67.
// Sans conversion, ces valeurs sont lues comme du SDR BT.709 : image grise et délavée.
function colorInfo(v) {
  const trc = v.color_transfer || '';
  const dovi = (v.side_data_list || []).find((d) => /dovi|dolby/i.test(d.side_data_type || ''));
  let hdr = null;
  if (trc === 'smpte2084') hdr = dovi ? 'Dolby Vision' : 'HDR10';
  else if (trc === 'arib-std-b67') hdr = 'HLG';
  else if (dovi) hdr = 'Dolby Vision';
  return {
    color_transfer: trc || null,
    color_primaries: v.color_primaries || null,
    color_space: v.color_space || null,
    color_range: v.color_range || null,
    dv_profile: dovi && dovi.dv_profile != null ? dovi.dv_profile : null,
    hdr,
  };
}

// Choix du filtre de tone mapping, testé une seule fois au premier film HDR.
// libplacebo (GPU via Vulkan) : meilleure qualité, gère le Dolby Vision. Sinon zscale (CPU).
let tonemapperPromise = null;
function getTonemapper() {
  if (tonemapperPromise) return tonemapperPromise;
  tonemapperPromise = (async () => {
    if (TONEMAP === 'none') return null;
    let filters = '';
    try { filters = (await run(FFMPEG, ['-hide_banner', '-filters'])).stdout; } catch { return null; }
    const has = (n) => new RegExp(`\\s${n}\\s`).test(filters);
    const testInput = ['-f', 'lavfi', '-i',
      'color=c=gray:s=128x72:d=0.2,format=yuv420p10le,setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc:range=tv'];
    const works = async (vf) => {
      try {
        const r = await run(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-nostdin', ...testInput, '-vf', vf, '-f', 'null', '-']);
        return r.code === 0;
      } catch { return false; }
    };
    if ((TONEMAP === 'auto' || TONEMAP === 'libplacebo') && has('libplacebo') && await works(libplaceboFilter())) return 'libplacebo';
    if ((TONEMAP === 'auto' || TONEMAP === 'zscale') && has('zscale') && has('tonemap')
      && await works(zscaleFilter({ color_transfer: 'smpte2084', color_primaries: 'bt2020', color_space: 'bt2020nc' }))) return 'zscale';
    return null;
  })();
  tonemapperPromise.then((t) => console.log(`  Tone mapping HDR -> SDR : ${t ? (t === 'libplacebo' ? 'libplacebo (GPU)' : 'zscale (CPU)') : 'indisponible'}`));
  return tonemapperPromise;
}

function libplaceboFilter() {
  // bt.2390 : courbe de référence de l'UIT, garde le détail des hautes lumières.
  // peak_detect (actif par défaut) adapte la courbe à chaque scène ; apply_dolbyvision lit les métadonnées DV.
  return 'libplacebo=tonemapping=bt.2390:colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv:format=yuv420p';
}

function zscaleFilter(v) {
  const tin = v.color_transfer === 'arib-std-b67' ? 'arib-std-b67' : 'smpte2084';
  const pin = v.color_primaries || 'bt2020';
  const min = v.color_space && v.color_space !== 'unknown' ? v.color_space : 'bt2020nc';
  const rin = v.color_range === 'pc' ? 'pc' : 'tv';
  return [
    `zscale=tin=${tin}:pin=${pin}:min=${min}:rin=${rin}:t=linear:npl=100`,
    'format=gbrpf32le',
    'zscale=p=bt709',
    'tonemap=tonemap=hable:desat=0',
    'zscale=t=bt709:m=bt709:r=tv',
    'format=yuv420p',
  ].join(',');
}

function videoEncodeArgs(p) {
  const a = [];
  switch (ENCODER) {
    case 'h264_amf': // GPU AMD (Radeon)
      a.push('-c:v', 'h264_amf', '-quality', 'quality', '-rc', 'vbr_peak',
        '-b:v', p.bitrate, '-maxrate', p.maxrate, '-bufsize', p.bufsize);
      break;
    case 'h264_nvenc': // GPU NVIDIA
      a.push('-c:v', 'h264_nvenc', '-preset', 'p5', '-rc', 'vbr', '-cq', String(p.crf + 2),
        '-b:v', '0', '-maxrate', p.maxrate, '-bufsize', p.bufsize);
      break;
    case 'h264_qsv': // iGPU Intel
      a.push('-c:v', 'h264_qsv', '-preset', 'faster', '-global_quality', String(p.crf + 2),
        '-maxrate', p.maxrate, '-bufsize', p.bufsize);
      break;
    default: // CPU
      a.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(p.crf),
        '-maxrate', p.maxrate, '-bufsize', p.bufsize);
  }
  a.push('-profile:v', 'high', '-force_key_frames', `expr:gte(t,n_forced*${SEG})`);
  return a;
}

class Job {
  constructor(manager, key, file, profile) {
    this.manager = manager;
    this.key = key;
    this.file = file;
    this.profile = profile;
    this.dir = path.join(manager.cacheDir, key);
    this.status = 'probing'; // probing | running | done | error
    this.error = null;
    this.info = null;
    this.duration = 0;
    this.progress = 0;
    this.ready = false;
    this.mode = null; // copy | transcode
    this.refs = 0;
    this.procs = [];
    this.hlsDone = false;
    this.subsDone = false;
    this.killed = false;
    this._lastEmit = 0;
    this._emitTimer = null;
  }

  emit(force) {
    const now = Date.now();
    if (force || now - this._lastEmit > 800) {
      clearTimeout(this._emitTimer);
      this._emitTimer = null;
      this._lastEmit = now;
      this.manager.emit('update', this);
    } else if (!this._emitTimer) {
      this._emitTimer = setTimeout(() => this.emit(true), 800);
    }
  }

  loadDone(meta) {
    Object.assign(this, { status: 'done', info: meta.info, duration: meta.duration, mode: meta.mode, tonemap: meta.tonemap || null });
    this.progress = this.duration;
    this.ready = true;
    this.hlsDone = this.subsDone = true;
    for (const s of this.info.subs) s.ready = s.supported && this.fileOk(s.file);
  }

  fileOk(rel) {
    try { return fs.statSync(path.join(this.dir, rel)).size > 0; } catch { return false; }
  }

  async start() {
    try {
      this.info = await probe(this.file);
      this.duration = this.info.duration;
      fs.mkdirSync(this.dir, { recursive: true });
      if (this.info.video.hdr) {
        this.tonemap = await getTonemapper();
        console.log(`[job ${this.key}] ${this.info.video.hdr} détecté : ${this.tonemap ? `conversion en SDR via ${this.tonemap}` : 'AUCUN filtre de tone mapping disponible, les couleurs seront ternes'}`);
      }
      this.status = 'running';
      this.emit(true);
      this.startHls();
      this.startSubs();
    } catch (e) {
      this.fail(e.message || String(e));
    }
  }

  fail(msg) {
    if (this.killed) return;
    this.status = 'error';
    this.error = msg;
    for (const p of this.procs) try { p.kill('SIGKILL'); } catch {}
    console.error(`[job ${this.key}] ERREUR : ${msg}`);
    this.emit(true);
  }

  startHls() {
    const { video, audio } = this.info;
    const p = PROFILES[this.profile] || PROFILES['1080p'];
    const canCopy = video.codec === 'h264' && ['yuv420p', 'yuvj420p'].includes(video.pix_fmt);
    this.mode = this.profile === 'source' && canCopy ? 'copy' : 'transcode';

    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-i', this.file,
      '-map', `0:${video.index}`];
    for (const a of audio) args.push('-map', `0:${a.index}`);

    if (this.mode === 'copy') {
      args.push('-c:v', 'copy');
    } else {
      const vf = [];
      const scale = p.height ? `scale=-2:'min(${p.height},ih)'` : null;
      if (video.hdr && this.tonemap === 'libplacebo') {
        vf.push(libplaceboFilter());
        if (scale) vf.push(scale);
      } else if (video.hdr && this.tonemap === 'zscale') {
        if (scale) vf.push(scale); // réduire d'abord : le tone mapping CPU coûte cher en 4K
        vf.push(zscaleFilter(video));
      } else {
        if (scale) vf.push(scale);
        vf.push('format=yuv420p');
      }
      args.push('-vf', vf.join(','), ...videoEncodeArgs(p));
      if (video.hdr && this.tonemap) {
        args.push('-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv');
      }
    }
    if (audio.length) args.push('-c:a', 'aac', '-b:a', '192k', '-ac', '2');

    const defaultAudio = Math.max(0, audio.findIndex((a) => a.default));
    const map = ['v:0,agroup:aud,name:video'];
    audio.forEach((a, i) => {
      let e = `a:${i},agroup:aud,name:audio${i}`;
      if (/^[a-z]{2,3}$/i.test(a.lang) && a.lang !== 'und') e += `,language:${a.lang}`;
      if (i === defaultAudio) e += ',default:yes';
      map.push(e);
    });

    args.push(
      '-map_metadata', '-1', '-max_muxing_queue_size', '4096',
      '-f', 'hls', '-hls_time', String(SEG), '-hls_list_size', '0',
      '-hls_playlist_type', 'event', '-hls_flags', 'independent_segments+temp_file',
      '-master_pl_name', 'master.m3u8',
      '-var_stream_map', audio.length ? map.join(' ') : 'v:0,name:video',
      '-hls_segment_filename', 'stream_%v/seg_%05d.ts',
      '-progress', 'pipe:1', '-nostats',
      'stream_%v/index.m3u8',
    );

    const proc = spawn(FFMPEG, args, { cwd: this.dir, windowsHide: true });
    this.procs.push(proc);
    let stderr = '';
    let buf = '';
    proc.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line.startsWith('out_time_us=')) {
          const us = parseInt(line.slice(12), 10);
          if (us > 0) {
            this.progress = Math.min(this.duration || Infinity, us / 1e6);
            this.checkReady();
            this.emit();
          }
        }
      }
    });
    proc.stderr.on('data', (d) => { stderr = (stderr + d).slice(-3000); });
    proc.on('error', (e) => this.fail(`Impossible de lancer ffmpeg (${FFMPEG}) : ${e.message}`));
    proc.on('close', (code) => {
      if (this.killed) return;
      if (code !== 0) return this.fail('ffmpeg : ' + (stderr.trim().split('\n').slice(-4).join(' | ') || `code ${code}`));
      this.hlsDone = true;
      this.progress = this.duration;
      this.checkReady();
      this.maybeFinalize();
    });
    this._readyTimer = setInterval(() => {
      this.checkReady();
      if (this.ready || this.status !== 'running') clearInterval(this._readyTimer);
    }, 1000);
  }

  checkReady() {
    if (this.ready) return;
    const enough = this.hlsDone || this.progress >= Math.min(SEG * 3, Math.max(0, this.duration - 1));
    if (enough && this.fileOk('master.m3u8') && this.fileOk('stream_video/index.m3u8')) {
      this.ready = true;
      this.emit(true);
    }
  }

  startSubs() {
    const subs = this.info.subs.filter((s) => s.supported);
    if (!subs.length) { this.subsDone = true; return; }
    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-i', this.file];
    for (const s of subs) args.push('-map', `0:${s.index}`, '-c:s', 'webvtt', s.file);
    const proc = spawn(FFMPEG, args, { cwd: this.dir, windowsHide: true });
    this.procs.push(proc);
    let stderr = '';
    proc.stderr.on('data', (d) => { stderr = (stderr + d).slice(-2000); });
    proc.on('error', () => {});
    proc.on('close', (code) => {
      if (this.killed) return;
      if (code !== 0) console.warn(`[job ${this.key}] extraction des sous-titres : ${stderr.trim().slice(-300)}`);
      for (const s of subs) s.ready = this.fileOk(s.file);
      this.subsDone = true;
      this.emit(true);
      this.maybeFinalize();
    });
  }

  maybeFinalize() {
    if (!this.hlsDone || !this.subsDone || this.status === 'error') return;
    this.status = 'done';
    try {
      fs.writeFileSync(path.join(this.dir, 'job.json'), JSON.stringify({
        status: 'done', info: this.info, duration: this.duration, mode: this.mode, tonemap: this.tonemap || null,
        file: this.file, profile: this.profile,
      }));
    } catch {}
    console.log(`[job ${this.key}] terminé : ${path.basename(this.file)} (${this.profile}, ${this.mode})`);
    this.emit(true);
  }

  kill() {
    this.killed = true;
    clearInterval(this._readyTimer);
    let pending = this.procs.filter((p) => p.exitCode === null);
    const cleanup = () => {
      fs.rm(this.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }, () => {});
    };
    if (!pending.length) return cleanup();
    for (const p of pending) {
      p.once('close', () => { if (--pending.length === 0) cleanup(); });
      try { p.kill('SIGKILL'); } catch {}
    }
  }

  public() {
    return {
      key: this.key,
      file: path.basename(this.file),
      title: (this.info && this.info.title) || path.parse(this.file).name,
      profile: this.profile,
      status: this.status,
      error: this.error,
      duration: this.duration,
      progress: this.progress,
      ready: this.ready,
      mode: this.mode,
      tonemap: this.tonemap || null,
      video: this.info ? this.info.video : null,
      audio: this.info ? this.info.audio : [],
      subs: this.info ? this.info.subs : [],
    };
  }
}

class MediaManager extends EventEmitter {
  constructor(cacheDir) {
    super();
    this.cacheDir = cacheDir;
    this.jobs = new Map();
    fs.mkdirSync(cacheDir, { recursive: true });
    // Supprime les conversions inachevées d'une session précédente
    for (const d of fs.readdirSync(cacheDir)) {
      const full = path.join(cacheDir, d);
      if (!fs.existsSync(path.join(full, 'job.json'))) {
        fs.rmSync(full, { recursive: true, force: true });
      }
    }
  }

  keyFor(file, profile) {
    const st = fs.statSync(file);
    return crypto.createHash('sha1')
      .update([file, st.size, Math.floor(st.mtimeMs), profile, ENCODER, CACHE_VERSION, TONEMAP].join('|'))
      .digest('hex').slice(0, 16);
  }

  get(key) { return this.jobs.get(key); }

  acquire(file, profile) {
    if (!PROFILES[profile]) profile = '1080p';
    const key = this.keyFor(file, profile);
    let job = this.jobs.get(key);
    if (!job) {
      job = new Job(this, key, file, profile);
      this.jobs.set(key, job);
      const metaPath = path.join(job.dir, 'job.json');
      let meta = null;
      try { meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')); } catch {}
      if (meta && meta.status === 'done') {
        job.loadDone(meta);
      } else {
        console.log(`[job ${key}] démarrage : ${path.basename(file)} (${profile}, encodeur ${ENCODER})`);
        job.start();
      }
    }
    job.refs++;
    return job;
  }

  release(key) {
    const job = this.jobs.get(key);
    if (!job) return;
    job.refs--;
    if (job.refs <= 0) {
      // Conversion terminée : on garde le cache. Sinon on arrête et on nettoie.
      if (job.status !== 'done') job.kill();
      this.jobs.delete(key);
    }
  }

  killAll() {
    for (const j of this.jobs.values()) if (j.status !== 'done') j.kill();
  }
}

module.exports = { MediaManager, PROFILES, ENCODER };
