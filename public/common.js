// Utilitaires partagés
const $ = (s, r = document) => r.querySelector(s);
const el = (tag, props = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k in e) e[k] = v;
    else e.setAttribute(k, v);
  }
  for (const k of kids) if (k != null) e.append(k);
  return e;
};
const store = {
  get(k, d = null) { try { const v = localStorage.getItem(k); return v === null ? d : v; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch {} },
};
const fmtSize = (b) => {
  if (!b) return '';
  const u = ['o', 'Ko', 'Mo', 'Go', 'To'];
  let i = 0;
  while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
  return `${b.toFixed(i > 2 ? 1 : 0)} ${u[i]}`;
};
const fmtTime = (s) => {
  if (!isFinite(s) || s < 0) s = 0;
  s = Math.floor(s);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
  return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0');
};
const LANGS = {
  fre: 'Français', fra: 'Français', fr: 'Français', eng: 'Anglais', en: 'Anglais', jpn: 'Japonais', ja: 'Japonais',
  spa: 'Espagnol', es: 'Espagnol', ger: 'Allemand', deu: 'Allemand', de: 'Allemand', ita: 'Italien', it: 'Italien',
  por: 'Portugais', pt: 'Portugais', kor: 'Coréen', ko: 'Coréen', chi: 'Chinois', zho: 'Chinois', zh: 'Chinois',
  rus: 'Russe', ru: 'Russe', ara: 'Arabe', ar: 'Arabe', dut: 'Néerlandais', nld: 'Néerlandais', und: 'Inconnu',
};
const langName = (l) => LANGS[(l || 'und').toLowerCase()] || l.toUpperCase();
// Icônes Lucide (https://lucide.dev) — noms en PascalCase : 'Play', 'Pause', 'Volume2'…
function icon(name, size = 18) {
  const node = window.lucide && lucide.icons[name];
  if (!node) return el('span');
  const svg = lucide.createElement(node);
  svg.setAttribute('width', size);
  svg.setAttribute('height', size);
  svg.classList.add('lucide');
  return svg;
}
function setIcon(target, name, size) {
  if (target.dataset.current === name) return;
  target.dataset.current = name;
  target.replaceChildren(icon(name, size));
}
function hydrateIcons(root = document) {
  root.querySelectorAll('i[data-icon]').forEach((i) => i.replaceWith(icon(i.dataset.icon, +i.dataset.size || 18)));
}
document.addEventListener('DOMContentLoaded', () => hydrateIcons());
if (document.readyState !== 'loading') hydrateIcons();

let toastTimer;
function toast(text, ic = null, ms = 2600) {
  let t = $('.toast');
  if (!t) { t = el('div', { class: 'toast' }); document.body.append(t); }
  t.replaceChildren(...(ic ? [icon(ic, 16)] : []), el('span', {}, text));
  t.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), ms);
}
async function api(url, opts = {}) {
  const headers = { 'content-type': 'application/json', ...(opts.headers || {}) };
  const pw = store.get('hostPassword');
  if (pw) headers['x-host-password'] = pw;
  const res = await fetch(url, { ...opts, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { const err = new Error(data.error || res.statusText); err.status = res.status; throw err; }
  return data;
}
function askPassword() {
  return new Promise((resolve) => {
    const m = $('#pwModal');
    m.classList.remove('hidden');
    $('#pw').focus();
    $('#pwForm').onsubmit = (e) => {
      e.preventDefault();
      store.set('hostPassword', $('#pw').value);
      m.classList.add('hidden');
      resolve();
    };
  });
}
// Liste de fichiers réutilisable (accueil + changement de film dans la salle)
function fileList({ container, search, onSelect }) {
  let files = [];
  let selected = null;
  const render = () => {
    const q = (search.value || '').toLowerCase().trim();
    const shown = files.filter((f) => !q || f.path.toLowerCase().includes(q));
    container.replaceChildren();
    if (!shown.length) {
      container.append(el('div', { class: 'empty' }, files.length ? 'Aucun résultat' : 'Aucune vidéo trouvée. Mets tes fichiers dans le dossier des vidéos puis actualise.'));
      return;
    }
    for (const f of shown) {
      const i = f.path.lastIndexOf('/');
      const row = el('div', { class: 'file' + (selected === f.path ? ' sel' : '') },
        el('div', { class: 'p' }, i >= 0 ? el('span', { class: 'dir' }, f.path.slice(0, i + 1)) : null, f.name),
        el('div', { class: 'sz' }, fmtSize(f.size)));
      row.onclick = () => { selected = f.path; render(); onSelect(f); };
      container.append(row);
    }
  };
  search.oninput = render;
  return {
    async load() {
      for (;;) {
        try {
          const d = await api('/api/files');
          files = d.files;
          render();
          return d;
        } catch (e) {
          if (e.status === 401) { await askPassword(); continue; }
          container.replaceChildren(el('div', { class: 'empty' }, 'Erreur : ' + e.message));
          return null;
        }
      }
    },
    get selected() { return selected; },
  };
}
