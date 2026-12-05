(async () => {
  let profile = store.get('profile', '1080p');
  const nameInput = $('#name');
  nameInput.value = store.get('name', '');

  const cfg = await api('/api/config');
  $('#encoder').textContent = 'Encodeur : ' + cfg.encoder;

  const renderProfiles = () => {
    const box = $('#profiles');
    box.replaceChildren();
    for (const p of cfg.profiles) {
      const c = el('div', { class: 'profile' + (p.id === profile ? ' sel' : '') }, el('b', {}, p.label), el('small', {}, p.desc));
      c.onclick = () => { profile = p.id; store.set('profile', profile); renderProfiles(); };
      box.append(c);
    }
  };
  if (!cfg.profiles.some((p) => p.id === profile)) profile = cfg.profiles[0].id;
  renderProfiles();

  const list = fileList({
    container: $('#files'),
    search: $('#search'),
    onSelect: () => ($('#create').disabled = false),
  });
  const d = await list.load();
  if (d) $('#mediaDir').textContent = d.mediaDir;
  $('#refresh').onclick = () => list.load();

  $('#create').onclick = async () => {
    const name = nameInput.value.trim();
    if (!name) { nameInput.focus(); return toast('Choisis un pseudo', 'UserRound'); }
    store.set('name', name);
    $('#create').disabled = true;
    try {
      const r = await api('/api/rooms', { method: 'POST', body: JSON.stringify({ file: list.selected, profile }) });
      store.set('host:' + r.id, r.hostKey);
      location.href = '/r/' + r.id;
    } catch (e) {
      toast('Erreur : ' + e.message, 'TriangleAlert');
      $('#create').disabled = false;
    }
  };

  $('#joinForm').onsubmit = (e) => {
    e.preventDefault();
    const v = $('#joinCode').value.trim();
    if (!v) return;
    const m = v.match(/\/r\/([\w-]+)/);
    location.href = '/r/' + (m ? m[1] : v);
  };
})();
