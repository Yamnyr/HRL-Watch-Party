(() => {
  const roomId = location.pathname.split('/').filter(Boolean).pop();
  const video = $('#video');
  const stage = $('#stage');

  let ws = null;
  let me = null;
  let settings = { controlMode: 'everyone', autoWait: true };
  let members = [];
  let job = null;
  let hls = null;
  let attachedKey = null;
  let mediaReady = false;
  let state = { playing: false, pos: 0, at: Date.now() };
  let offset = 0;
  const samples = [];
  let fatal = false;
  let lastStatus = null;
  let bufferingSince = null;
  let playPending = false;
  let dragging = null;
  let endedSent = false;
  let reconnectDelay = 1000;
  let autoPausedRoom = false;

  // ---------- Temps & synchro ----------
  const serverNow = () => Date.now() + offset;
  const canControl = () => !!me && (me.isHost || settings.controlMode === 'everyone');
  const duration = () => (job && job.duration) || video.duration || 0;
  const expected = () => {
    let p = state.playing ? state.pos + (serverNow() - state.at) / 1000 : state.pos;
    if (job && job.duration) p = Math.min(p, job.duration);
    return Math.max(0, p);
  };
  // Portion déjà convertie (on ne peut pas aller au-delà pendant la conversion)
  const available = () => (!job ? 0 : job.status === 'done' ? job.duration : Math.max(0, job.progress - 6));
  const current = () => (mediaReady ? video.currentTime : expected());

  const send = (m) => ws && ws.readyState === 1 && ws.send(JSON.stringify(m));

  function seekTo(t) {
    t = Math.max(0, Math.min(t, available() || t));
    if (Math.abs(video.currentTime - t) > 0.05) video.currentTime = t;
  }

  function tryPlay() {
    if (playPending || !video.paused) return;
    playPending = true;
    video.play()
      .then(() => $('#unlock').classList.add('hidden'))
      .catch((err) => { if (err && err.name === 'NotAllowedError') $('#unlock').classList.remove('hidden'); })
      .finally(() => (playPending = false));
  }

  function syncTick(forceSeek) {
    reportStatus();
    if (!mediaReady || dragging) return;
    const exp = expected();

    if (!state.playing) {
      if (!video.paused) video.pause();
      video.playbackRate = 1;
      $('#unlock').classList.add('hidden');
      if (!video.seeking && Math.abs(video.currentTime - exp) > (forceSeek ? 0.05 : 0.3)) seekTo(exp);
      return;
    }

    if (forceSeek) seekTo(exp);
    if (video.ended || exp >= duration() - 0.3) {
      if (!endedSent && duration()) { endedSent = true; send({ type: 'ended' }); }
      return;
    }
    if (video.paused) tryPlay();
    if (video.seeking || video.readyState < 3) return;

    const drift = video.currentTime - exp;
    const ad = Math.abs(drift);
    if (ad > 4) {
      // Gros écart : on saute (au-delà, rattraper en accéléré prendrait trop longtemps)
      seekTo(exp + 0.3);
      video.playbackRate = 1;
    } else if (ad > 0.08) {
      // Rattrapage progressif sans recharger : jusqu'à ±25 % de vitesse selon l'écart.
      // Un saut forcerait un rechargement… et bloquerait potentiellement toute la salle.
      const k = Math.min(0.25, 0.04 + ad * 0.06);
      video.playbackRate = drift > 0 ? 1 - k : 1 + k;
    } else {
      video.playbackRate = 1;
    }
  }
  setInterval(() => syncTick(false), 400);
  document.addEventListener('visibilitychange', () => !document.hidden && syncTick(true));

  // Secondes déjà chargées devant la tête de lecture
  function bufferAhead() {
    const t = video.currentTime;
    for (let i = 0; i < video.buffered.length; i++) {
      if (video.buffered.start(i) <= t + 0.3 && video.buffered.end(i) > t) return video.buffered.end(i) - t;
    }
    return 0;
  }

  const RESUME_AHEAD = 8; // s de marge exigées avant de relancer après une pause auto
  let waitSince = null;
  function reportStatus() {
    let s;
    if (!job || !job.ready) s = 'preparing';
    else if (!mediaReady) s = 'buffering';
    else {
      let ok = video.ended || (video.readyState >= 3 && !video.seeking) || available() < expected();
      // Pendant une pause auto, on ne se déclare prêt qu'avec une vraie marge,
      // pour éviter de re-bloquer tout le monde 2 secondes après la reprise.
      if (ok && autoPausedRoom) {
        const need = Math.min(RESUME_AHEAD, duration() - video.currentTime - 0.5, available() - video.currentTime - 0.5);
        waitSince = waitSince || Date.now();
        if (bufferAhead() < need && Date.now() - waitSince < 25000) ok = false;
      } else if (!autoPausedRoom) waitSince = null;
      if (ok) { bufferingSince = null; s = 'ready'; }
      else {
        bufferingSince = bufferingSince || Date.now();
        s = Date.now() - bufferingSince > 1500 || autoPausedRoom ? 'buffering' : lastStatus || 'buffering';
      }
    }
    if (s !== lastStatus) { lastStatus = s; send({ type: 'status', status: s }); }
  }

  // Santé de la connexion, visible par tout le monde dans la liste des spectateurs
  setInterval(() => {
    if (!mediaReady) return;
    send({ type: 'stats', ahead: Math.round(bufferAhead()), bw: hls ? Math.round(hls.bandwidthEstimate || 0) : 0 });
  }, 3000);

  // ---------- Média ----------
  function overlay(text, sub = '', pct = null, spinner = true) {
    $('#overlay').classList.remove('hidden');
    $('#ovText').textContent = text;
    $('#ovSub').textContent = sub;
    $('.spinner', $('#overlay')).classList.toggle('hidden', !spinner);
    $('#ovBar').classList.toggle('hidden', pct === null);
    if (pct !== null) $('#ovBar > div').style.width = Math.round(pct * 100) + '%';
  }
  const hideOverlay = () => $('#overlay').classList.add('hidden');

  function detach() {
    if (hls) { hls.destroy(); hls = null; }
    video.querySelectorAll('track').forEach((t) => t.remove());
    video.removeAttribute('src');
    video.load();
    attachedKey = null;
    mediaReady = false;
    endedSent = false;
  }

  function attach() {
    attachedKey = job.key;
    mediaReady = false;
    const src = `/hls/${job.key}/master.m3u8`;
    if (window.Hls && Hls.isSupported()) {
      hls = new Hls({
        startPosition: Math.min(expected(), available()),
        maxBufferLength: 60,
        maxMaxBufferLength: 180,
        maxBufferSize: 300 * 1000 * 1000,
        backBufferLength: 30,
        abrEwmaDefaultEstimate: 20e6,
      });
      hls.loadSource(src);
      hls.attachMedia(video);
      hls.on(Hls.Events.MANIFEST_PARSED, () => setAudio(audioIdx));
      hls.on(Hls.Events.ERROR, (_, d) => {
        if (!d.fatal) return;
        if (d.type === Hls.ErrorTypes.NETWORK_ERROR) setTimeout(() => hls && hls.startLoad(), 1500);
        else if (d.type === Hls.ErrorTypes.MEDIA_ERROR) hls.recoverMediaError();
        else overlay('Erreur de lecture', d.details, null, false);
      });
    } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = src; // Safari : HLS natif
    } else {
      overlay('Navigateur non supporté', 'Essaie avec Chrome, Edge, Firefox ou Safari.', null, false);
    }
  }

  video.addEventListener('loadedmetadata', () => {
    if (!attachedKey) return;
    mediaReady = true;
    hideOverlay();
    if (!hls) setAudio(audioIdx);
    setSub(subIdx);
    syncTick(true);
  });
  video.addEventListener('ended', () => { if (!endedSent) { endedSent = true; send({ type: 'ended' }); } });

  function setJob(j) {
    if (!j) { overlay('Aucun film chargé', "L'hôte doit choisir un fichier.", null, false); return; }
    const changed = !job || job.key !== j.key;
    const subsBefore = job && job.key === j.key ? job.subs.map((s) => s.ready).join() : null;
    job = j;
    if (changed) {
      detach();
      currentSub = -1;
      pickDefaultTracks();
      renderLangMenu();
      const res = j.video ? ` · ${j.video.width}×${j.video.height}` : '';
      $('#title').innerHTML = '';
      const hdr = j.video && j.video.hdr ? (j.tonemap ? ` · ${j.video.hdr} → SDR` : ` · ${j.video.hdr} (couleurs non converties)`) : '';
      $('#title').append(el('b', {}, j.title), ` — ${j.profile}${res}${j.mode === 'copy' ? ' · sans perte' : ''}${hdr}`);
      document.title = `${j.title} · WatchParty`;
    } else if (subsBefore !== j.subs.map((s) => s.ready).join()) {
      // Une piste vient d'être extraite : on l'active si c'est la langue préférée
      const pref = store.get('subLang', 'off');
      if (subIdx < 0 && pref !== 'off') {
        const i = j.subs.findIndex((s) => s.ready && s.lang === pref);
        if (i >= 0) { subIdx = i; if (mediaReady) setSub(i); }
      }
      renderLangMenu();
    }

    if (j.status === 'error') return overlay('Erreur pendant la préparation du film', j.error || '', null, false);
    if (!j.ready) {
      const pct = j.duration ? j.progress / j.duration : 0;
      return overlay(
        j.status === 'probing' ? 'Analyse du fichier…' : 'Préparation du flux…',
        j.status === 'probing' ? '' : `${Math.round(pct * 100)} % · ${j.mode === 'copy' ? 'copie rapide sans ré-encodage' : 'ré-encodage en cours'} — la lecture démarre dans quelques secondes`,
        j.status === 'probing' ? null : pct,
      );
    }
    if (attachedKey !== j.key) {
      overlay('Chargement de la vidéo…');
      attach();
    }
  }

  // ---------- Pistes audio / sous-titres ----------
  const chLabel = (c) => (c >= 8 ? '7.1' : c >= 6 ? '5.1' : c === 1 ? 'mono' : 'stéréo');

  let audioIdx = 0;
  let subIdx = -1;
  let currentSub = -1;
  let lastSub = -1; // dernière piste utilisée, pour le bouton CC

  const subUsable = (s) => s && s.supported && s.ready;

  function pickDefaultTracks() {
    const aPref = store.get('audioLang');
    audioIdx = job.audio.findIndex((a) => aPref && a.lang === aPref);
    if (audioIdx < 0) audioIdx = Math.max(0, job.audio.findIndex((a) => a.default));
    const sPref = store.get('subLang', 'off');
    subIdx = sPref === 'off' ? -1 : job.subs.findIndex((s) => subUsable(s) && s.lang === sPref);
    lastSub = subIdx >= 0 ? subIdx : job.subs.findIndex(subUsable);
  }

  function menuItem({ label, sub, selected, disabled, onClick }) {
    const b = el('button', {
      type: 'button', class: 'pop-item' + (selected ? ' sel' : ''), disabled: !!disabled,
      role: 'menuitemradio', 'aria-checked': selected ? 'true' : 'false',
    },
    el('span', { class: 'chk' }, selected ? icon('Check', 16) : null),
    el('span', { class: 'pi-text' }, el('span', { class: 'pi-label' }, label), sub ? el('span', { class: 'pi-sub' }, sub) : null));
    b.onclick = onClick;
    return b;
  }

  function renderLangMenu() {
    if (!job) return;
    const nA = job.audio.length, nS = job.subs.length;

    const aList = $('#audioList');
    aList.replaceChildren(...job.audio.map((a, i) => menuItem({
      label: langName(a.lang),
      sub: [a.title, `${a.codec.toUpperCase()} ${chLabel(a.channels)}`].filter(Boolean).join(' · '),
      selected: i === audioIdx,
      onClick: () => chooseAudio(i),
    })));

    const sList = $('#subList');
    sList.replaceChildren(
      menuItem({ label: 'Désactivés', selected: subIdx < 0, onClick: () => chooseSub(-1) }),
      ...job.subs.map((s, i) => menuItem({
        label: langName(s.lang) + (s.forced ? ' (forcés)' : ''),
        sub: !s.supported ? 'Format image, non supporté'
          : !s.ready ? 'Extraction en cours…'
          : [s.title, s.codec === 'subrip' ? 'SRT' : s.codec.toUpperCase()].filter(Boolean).join(' · '),
        selected: i === subIdx,
        disabled: !subUsable(s),
        onClick: () => chooseSub(i),
      })),
    );

    $('#audioCol').classList.toggle('hidden', nA < 2);
    $('#subCol').classList.toggle('hidden', nS === 0);
    $('#subFoot').classList.toggle('hidden', nS === 0);
    $('#langAnchor').classList.toggle('hidden', nA < 2 && nS === 0);
    $('#ccBtn').classList.toggle('hidden', !job.subs.some(subUsable));
    $('#ccBtn').classList.toggle('on', subIdx >= 0);
    $('#langPop').classList.toggle('single', nA < 2 || nS === 0);
  }

  function chooseAudio(i) {
    audioIdx = i;
    store.set('audioLang', job.audio[i].lang);
    setAudio(i);
    renderLangMenu();
    toast(`Audio : ${langName(job.audio[i].lang)}`, 'AudioLines', 1600);
  }

  function chooseSub(i) {
    subIdx = i;
    if (i >= 0) lastSub = i;
    store.set('subLang', i < 0 ? 'off' : job.subs[i].lang);
    setSub(i);
    renderLangMenu();
  }

  function toggleSubs() {
    if (!job) return;
    if (subIdx >= 0) chooseSub(-1);
    else {
      const i = subUsable(job.subs[lastSub]) ? lastSub : job.subs.findIndex(subUsable);
      if (i >= 0) chooseSub(i);
    }
    toast(subIdx >= 0 ? `Sous-titres : ${langName(job.subs[subIdx].lang)}` : 'Sous-titres désactivés', 'Captions', 1600);
  }

  function setAudio(i) {
    if (!job || !job.audio[i]) return;
    if (hls) { if (hls.audioTracks.length > i && hls.audioTrack !== i) hls.audioTrack = i; }
    else if (video.audioTracks) for (let k = 0; k < video.audioTracks.length; k++) video.audioTracks[k].enabled = k === i;
  }

  function setSub(i) {
    currentSub = i;
    video.querySelectorAll('track').forEach((t) => t.remove());
    for (const t of video.textTracks) t.mode = 'disabled';
    const s = job && job.subs[i];
    if (!subUsable(s)) return;
    const t = el('track', { kind: 'subtitles', label: langName(s.lang), srclang: (s.lang || 'und').slice(0, 2), src: `/hls/${job.key}/${s.file}` });
    t.default = true;
    video.append(t);
    t.track.mode = 'showing';
    t.addEventListener('load', () => (t.track.mode = 'showing'));
  }

  // Panneau audio / sous-titres
  const pop = $('#langPop');
  const popOpen = () => !pop.classList.contains('hidden');
  function togglePop(force) {
    const open = force ?? !popOpen();
    pop.classList.toggle('hidden', !open);
    $('#langBtn').classList.toggle('on', open);
    $('#langBtn').setAttribute('aria-expanded', open);
    if (open) { renderLangMenu(); wake(); }
  }
  $('#langBtn').onclick = (e) => { e.stopPropagation(); togglePop(); };
  $('#ccBtn').onclick = toggleSubs;
  document.addEventListener('pointerdown', (e) => {
    if (popOpen() && !e.target.closest('#langAnchor')) togglePop(false);
  });

  // Taille des sous-titres (locale)
  function setSubSize(v) {
    stage.classList.remove('subs-s', 'subs-m', 'subs-l');
    stage.classList.add('subs-' + v);
    store.set('subSize', v);
    $('#subSize').querySelectorAll('button').forEach((b) => b.classList.toggle('sel', b.dataset.v === v));
  }
  $('#subSize').querySelectorAll('button').forEach((b) => (b.onclick = () => setSubSize(b.dataset.v)));
  setSubSize(store.get('subSize', 'm'));

  // ---------- Contrôles ----------
  function denied() { toast("Seul l'hôte contrôle la lecture dans cette salle", 'Crown'); }
  function togglePlay() {
    if (!job || !job.ready) return;
    if (!canControl()) return denied();
    if (state.playing) send({ type: 'pause', pos: current() });
    else send({ type: 'play', pos: current() >= duration() - 1 ? 0 : current() });
  }
  function requestSeek(t) {
    if (!canControl()) return denied();
    t = Math.max(0, Math.min(t, available()));
    send({ type: 'seek', pos: t });
  }

  $('#playBtn').onclick = togglePlay;
  $('#back10').onclick = () => requestSeek(current() - 10);
  $('#fwd10').onclick = () => requestSeek(current() + 10);
  // Au doigt : un premier tap affiche les contrôles, le suivant met en pause / lecture
  let tapWasIdle = false, tapIsTouch = false;
  video.addEventListener('pointerdown', (e) => { tapIsTouch = e.pointerType !== 'mouse'; tapWasIdle = stage.classList.contains('idle'); }, true);
  video.addEventListener('click', () => {
    if (popOpen()) return togglePop(false);
    if (tapIsTouch && tapWasIdle) return wake();
    togglePlay();
  });
  video.addEventListener('dblclick', toggleFs);
  $('#unlockBtn').onclick = () => { $('#unlock').classList.add('hidden'); tryPlay(); };

  // Volume (local)
  const vol = $('#vol');
  video.volume = +store.get('volume', 1);
  video.muted = store.get('muted') === '1';
  vol.value = video.volume;
  const updMute = () => setIcon($('#muteBtn'), video.muted || video.volume === 0 ? 'VolumeX' : 'Volume2');
  updMute();
  vol.oninput = () => { video.volume = +vol.value; video.muted = false; store.set('volume', vol.value); store.set('muted', '0'); updMute(); };
  $('#muteBtn').onclick = () => { video.muted = !video.muted; store.set('muted', video.muted ? '1' : '0'); updMute(); };

  // Plein écran
  function toggleFs() {
    if (document.fullscreenElement) document.exitFullscreen();
    else if (stage.requestFullscreen) stage.requestFullscreen().catch(() => {});
    else if (video.webkitEnterFullscreen) video.webkitEnterFullscreen();
  }
  $('#fsBtn').onclick = toggleFs;

  // Barre de progression (clic + glisser)
  const seek = $('#seek');
  const ratioAt = (e) => {
    const r = seek.getBoundingClientRect();
    return Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
  };
  seek.addEventListener('pointerdown', (e) => {
    if (!job || !job.ready) return;
    if (!canControl()) return denied();
    seek.setPointerCapture(e.pointerId);
    dragging = { t: ratioAt(e) * duration() };
  });
  seek.addEventListener('pointermove', (e) => {
    const t = ratioAt(e) * duration();
    const h = $('#hoverT');
    h.classList.remove('hidden');
    h.style.left = ratioAt(e) * 100 + '%';
    h.textContent = fmtTime(t) + (t > available() + 1 ? ' (pas encore prêt)' : '');
    if (dragging) dragging.t = t;
  });
  seek.addEventListener('pointerleave', () => $('#hoverT').classList.add('hidden'));
  seek.addEventListener('pointerup', () => {
    if (!dragging) return;
    const t = dragging.t;
    dragging = null;
    requestSeek(t);
  });

  // Clavier
  document.addEventListener('keydown', (e) => {
    if (e.target.matches('input, select, textarea')) return;
    if (e.code === 'Space' || e.key === 'k') { e.preventDefault(); togglePlay(); }
    else if (e.key === 'ArrowLeft') requestSeek(current() - 10);
    else if (e.key === 'ArrowRight') requestSeek(current() + 10);
    else if (e.key === 'f') toggleFs();
    else if (e.key === 'm') $('#muteBtn').click();
    else if (e.key === 'c') toggleSubs();
    else if (e.key === 'Escape') togglePop(false);
  });

  // Masquage auto des contrôles
  let idleTimer;
  const wake = () => {
    stage.classList.remove('idle');
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => state.playing && !popOpen() && stage.classList.add('idle'), 2500);
  };
  stage.addEventListener('pointermove', wake);
  stage.addEventListener('pointerdown', wake);

  // Rendu de l'interface
  setInterval(() => {
    const d = duration();
    const cur = dragging ? dragging.t : current();
    const pct = (x) => (d ? Math.min(100, (x / d) * 100) : 0) + '%';
    $('#prog').style.width = pct(cur);
    $('#knob').style.left = pct(cur);
    $('#avail').style.width = pct(available());
    let bufEnd = 0;
    for (let i = 0; i < video.buffered.length; i++) {
      if (video.buffered.start(i) <= video.currentTime + 0.5) bufEnd = Math.max(bufEnd, video.buffered.end(i));
    }
    $('#buf').style.width = pct(bufEnd);
    $('#time').textContent = `${fmtTime(cur)} / ${fmtTime(d)}`;
    setIcon($('#playBtn'), state.playing ? 'Pause' : 'Play');
    const lock = !canControl();
    seek.classList.toggle('locked', lock);
    ['#back10', '#fwd10'].forEach((s) => ($(s).disabled = lock));
    if (!state.playing) stage.classList.remove('idle');
  }, 200);

  function flash(name) {
    const f = $('#flash');
    f.replaceChildren(icon(name, 34));
    f.classList.remove('go');
    void f.offsetWidth;
    f.classList.add('go');
  }

  // ---------- Membres, chat, réactions ----------
  function renderMembers() {
    const ul = $('#members');
    ul.replaceChildren();
    for (const m of members) {
      const health = !(me && me.isHost) || m.ahead == null ? null
        : el('span', { class: 'health ' + (m.ahead >= 15 ? 'good' : m.ahead >= 5 ? 'mid' : 'bad'), title: 'Secondes de vidéo déjà chargées' + (m.bw ? ` · débit estimé ${(m.bw / 1e6).toFixed(1)} Mb/s` : '') },
          `${m.ahead} s` + (m.bw ? ` · ${(m.bw / 1e6).toFixed(0)} Mb/s` : ''));
      ul.append(el('li', {},
        el('span', { class: 'dot ' + m.status, title: { ready: 'Prêt', buffering: 'Chargement…', preparing: 'En attente' }[m.status] }),
        el('span', { class: 'mname' }, m.name),
        m.isHost ? el('span', { class: 'crown', title: 'Hôte' }, icon('Crown', 14)) : null,
        me && me.isHost && m.exempt ? el('span', { class: 'slow', title: "Connexion lente : la salle ne l'attend plus, il rattrape seul" }, icon('Snail', 14)) : null,
        me && m.id === me.id ? el('span', { class: 'you' }, '(toi)') : null,
        health));
    }
    $('#count').textContent = members.length;
  }

  function addMsg(entry) {
    const box = $('#msgs');
    const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
    const time = new Date(entry.t).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
    box.append(entry.system
      ? el('div', { class: 'msg sys', title: time }, entry.text)
      : el('div', { class: 'msg', title: time }, el('b', {}, entry.from), entry.text));
    while (box.children.length > 200) box.firstChild.remove();
    if (atBottom) box.scrollTop = box.scrollHeight;
  }
  $('#chatForm').onsubmit = (e) => {
    e.preventDefault();
    const v = $('#chatInput').value.trim();
    if (v) send({ type: 'chat', text: v });
    $('#chatInput').value = '';
  };

  for (const em of ['😂', '😱', '😍', '👏', '🔥', '💀', '😭', '🍿']) {
    $('#emojis').append(el('button', { type: 'button', onclick: () => send({ type: 'reaction', emoji: em }) }, em));
  }
  function showReaction(emoji, from) {
    const r = el('div', { class: 'reaction' }, emoji, el('small', {}, from));
    r.style.left = 8 + Math.random() * 84 + '%';
    $('#reactions').append(r);
    setTimeout(() => r.remove(), 2700);
  }

  // ---------- Outils hôte ----------
  function updateHostUI() {
    $('#hostTools').classList.toggle('hidden', !(me && me.isHost));
    $('#controlMode').value = settings.controlMode;
    $('#autoWait').checked = settings.autoWait;
  }
  $('#controlMode').onchange = (e) => send({ type: 'settings', controlMode: e.target.value });
  $('#autoWait').onchange = (e) => send({ type: 'settings', autoWait: e.target.checked });

  let picker = null;
  $('#changeFile').onclick = async () => {
    $('#fileModal').classList.remove('hidden');
    const cfg = await api('/api/config');
    const ps = $('#fProfile');
    ps.replaceChildren(...cfg.profiles.map((p) => el('option', { value: p.id, selected: job && job.profile === p.id }, 'Qualité : ' + p.label)));
    picker = fileList({ container: $('#fFiles'), search: $('#fSearch'), onSelect: () => ($('#fLoad').disabled = false) });
    picker.load();
  };
  $('#fCancel').onclick = () => $('#fileModal').classList.add('hidden');
  $('#fLoad').onclick = () => {
    if (!picker || !picker.selected) return;
    send({ type: 'load', file: picker.selected, profile: $('#fProfile').value, password: store.get('hostPassword') || '' });
    $('#fileModal').classList.add('hidden');
  };

  $('#invite').onclick = async () => {
    const url = `${location.origin}/r/${roomId}`;
    try { await navigator.clipboard.writeText(url); toast('Lien copié : ' + url, 'Link'); }
    catch { prompt("Copie ce lien et envoie-le à tes amis :", url); }
  };

  // ---------- WebSocket ----------
  const ACTIONS = {
    play: (by) => [`${by} a lancé la lecture`, 'Play'],
    pause: (by) => [`${by} a mis pause`, 'Pause'],
    seek: (by) => [`${by} est allé à ${fmtTime(state.pos)}`, 'FastForward'],
    autopause: (by) => [`Pause : on attend ${by}…`, 'Hourglass'],
    autoresume: () => ['Tout le monde est prêt, c\'est reparti', 'Play'],
    ended: () => ['Fin du film', 'Clapperboard'],
  };

  function handle(m) {
    switch (m.type) {
      case 'welcome':
        me = m.you;
        settings = { controlMode: m.room.controlMode, autoWait: m.room.autoWait };
        members = m.members;
        offset = m.t - Date.now();
        state = m.state;
        autoPausedRoom = !!m.room.autoPaused;
        $('#msgs').replaceChildren();
        m.room.chat.forEach(addMsg);
        renderMembers();
        updateHostUI();
        lastStatus = null;
        reconnectDelay = 1000;
        setJob(m.job);
        syncTick(true);
        break;
      case 'state': {
        const prevPos = state.pos;
        state = m.state;
        autoPausedRoom = !state.playing && (m.action === 'autopause' || (autoPausedRoom && m.action === 'seek'));
        endedSent = false;
        const f = ACTIONS[m.action];
        if (f && !(me && m.by && m.action !== 'autopause' && m.by === myName && ['play', 'pause'].includes(m.action))) toast(...f(m.by || ''));
        if (m.action === 'play' || m.action === 'autoresume') flash('Play');
        else if (m.action === 'pause' || m.action === 'autopause') flash('Pause');
        else if (m.action === 'seek') flash(state.pos >= prevPos ? 'FastForward' : 'Rewind');
        syncTick(['seek', 'load', 'pause', 'autopause'].includes(m.action) || Math.abs(prevPos - state.pos) > 1);
        wake();
        break;
      }
      case 'members': members = m.members; renderMembers(); break;
      case 'chat': addMsg(m.entry); break;
      case 'job': setJob(m.job); break;
      case 'settings': settings = { controlMode: m.controlMode, autoWait: m.autoWait }; updateHostUI(); break;
      case 'reaction': showReaction(m.emoji, m.from); break;
      case 'pong': {
        const now = Date.now();
        const rtt = now - m.c;
        samples.push({ rtt, off: m.s + rtt / 2 - now });
        if (samples.length > 12) samples.shift();
        offset = samples.reduce((a, b) => (b.rtt < a.rtt ? b : a)).off;
        break;
      }
      case 'error':
        toast(m.error, 'TriangleAlert', 4000);
        if (m.fatal) { fatal = true; overlay(m.error, '', null, false); }
        break;
    }
  }

  let myName = '';
  function connect() {
    ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
    ws.onopen = () => {
      ws.send(JSON.stringify({ type: 'join', roomId, name: myName, hostKey: store.get('host:' + roomId) }));
      for (let i = 0; i < 5; i++) setTimeout(() => send({ type: 'ping', c: Date.now() }), 150 * i);
    };
    ws.onmessage = (e) => { try { handle(JSON.parse(e.data)); } catch (err) { console.error(err); } };
    ws.onclose = () => {
      if (fatal) return;
      toast('Connexion perdue, reconnexion…', 'WifiOff');
      setTimeout(connect, reconnectDelay);
      reconnectDelay = Math.min(reconnectDelay * 2, 10000);
    };
  }
  setInterval(() => send({ type: 'ping', c: Date.now() }), 5000);

  // ---------- Entrée dans la salle ----------
  (async () => {
    try {
      const info = await api('/api/rooms/' + encodeURIComponent(roomId));
      if (info.job) $('#joinInfo').textContent = `Au programme : ${info.job.title}. ${info.members} personne(s) dans la salle.`;
    } catch (e) {
      overlay("Cette salle n'existe pas", 'Le lien est peut-être erroné, ou le serveur a redémarré.', null, false);
      return;
    }
    overlay('En attente…', '', null, false);
    $('#joinModal').classList.remove('hidden');
    const input = $('#joinName');
    input.value = store.get('name', '');
    input.focus();
    $('#joinForm').onsubmit = (e) => {
      e.preventDefault();
      myName = input.value.trim() || 'Invité';
      store.set('name', myName);
      $('#joinModal').classList.add('hidden');
      overlay('Connexion…');
      connect();
    };
  })();
})();
