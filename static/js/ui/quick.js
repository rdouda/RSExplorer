// The Win+E window: recent files and search, all from the keyboard. It is a page of its own in a
// small window (see `toggle_quick` in src/shell.rs), so it does not start the whole app.

import { html, useEffect, useMemo, useRef, useState } from '/vendor/preact.js';
import { get, post } from '../lib/api.js';
import { native } from '../lib/native.js';
import { fuzzy } from '../lib/fuzzy.js';
import { Icon, EntryIcon, FolderIcon } from '../lib/icons.js';
import { baseName, cls, debounce, parentPath, relTime } from '../lib/util.js';

const OPEN_APP = { type: 'app', key: 'rsx' };

function applyLook({ theme = 'system', accent = 'cobalt', density = 'comfortable' }) {
  const d = document.documentElement;
  if (theme === 'system') delete d.dataset.theme; else d.dataset.theme = theme;
  d.dataset.accent = accent; d.dataset.density = density;
}

export function Quick() {
  const [q, setQ] = useState('');
  const [at, setAt] = useState(0);
  const [recent, setRecent] = useState({ files: [], folders: [] });
  const [apps, setApps] = useState([]);
  const [found, setFound] = useState({ q: '', entries: [] });
  const [error, setError] = useState('');
  const input = useRef(null);
  const list = useRef(null);
  const query = q.trim();
  // Where the pointer was last seen. The window opening under it must not move the selection.
  const pointer = useRef(null);

  const load = () => {
    setQ(''); setAt(0); setError('');
    pointer.current = null;
    input.current?.focus();
    get('/api/settings').then(({ settings = {} }) => {
      applyLook(settings);
      const folders = (settings.recents || []).filter((r) => parentPath(r.p)).slice(0, 5);
      setRecent((r) => ({ ...r, folders }));
    }).catch(() => {});
    get('/api/recent').then((r) => setRecent((old) => ({ ...old, files: r.entries.slice(0, 8) }))).catch(() => {});
    get('/api/apps').then((r) => setApps(r.apps)).catch(() => {});
  };

  useEffect(() => {
    window.__native = (m) => { if (m.type === 'quickShow') load(); };
    load();
    requestAnimationFrame(() => requestAnimationFrame(() => native('ready')));
  }, []);

  const search = useMemo(() => debounce(async (text) => {
    try { const r = await get('/api/search', { q: text, limit: 30 }); setFound({ q: text, entries: r.entries }); }
    catch (_) { setFound({ q: text, entries: [] }); }
  }, 45), []);
  useEffect(() => { setAt(0); if (query.length > 1) search(query); }, [query]);

  const rows = useMemo(() => {
    // With nothing typed, Enter just opens the app.
    if (!query) {
      return [
        OPEN_APP,
        ...recent.files.map((e) => ({ type: 'file', key: e.path, e, sec: 'Recent files', note: relTime(e.opened) })),
        ...recent.folders.map((r) => ({ type: 'dir', key: `d:${r.p}`, path: r.p, sec: 'Recent folders' })),
      ];
    }
    const programs = apps.map((a) => ({ a, m: fuzzy(query, a.name) })).filter((x) => x.m && x.m.score > query.length * 7)
      .sort((x, y) => y.m.score - x.m.score).slice(0, 3).map(({ a }) => ({ type: 'program', key: a.path, a, sec: 'Programs' }));
    const hits = query.length > 1 ? found.entries.filter((e) => e.ext !== 'lnk').map((e) => ({ type: e.isDir ? 'dir' : 'file', key: e.path, e, path: e.path, sec: 'Files and folders' })) : [];
    return [...programs, ...hits, OPEN_APP];
  }, [query, recent, apps, found]);

  const sel = Math.min(at, rows.length - 1);
  useEffect(() => { list.current?.querySelector('.on')?.scrollIntoView({ block: 'nearest' }); }, [sel, rows]);

  const hover = (e, i) => {
    const was = pointer.current, now = `${e.screenX},${e.screenY}`;
    pointer.current = now;
    if (was !== null && was !== now && sel !== i) setAt(i);
  };

  const inApp = (what) => native('quickOpen', what);
  const run = async (r, reveal = false) => {
    if (!r) return;
    if (r.type === 'app') return inApp({});
    if (r.type === 'dir') return inApp({ path: r.path });
    const path = r.type === 'program' ? r.a.path : r.e.path;
    if (reveal) return inApp({ path });
    try { await post('/api/open', { path }); native('quickHide'); }
    catch (e) { setError(e.message); }
  };

  const onKey = (e) => {
    const move = e.key === 'ArrowDown' || (e.key === 'Tab' && !e.shiftKey) ? 1 : e.key === 'ArrowUp' || e.key === 'Tab' ? -1 : 0;
    if (move) { e.preventDefault(); setAt((sel + move + rows.length) % rows.length); }
    else if (e.key === 'Escape') { e.preventDefault(); if (q) setQ(''); else native('quickHide'); }
    else if (e.key === 'Enter') {
      e.preventDefault();
      if (e.shiftKey && query) inApp({ search: query }); else run(rows[sel], e.ctrlKey);
    } else if (e.ctrlKey && e.key.toLowerCase() === 'o') { e.preventDefault(); inApp({}); }
  };

  return html`<div class="pal quick" role="dialog" aria-label="Quick open" onContextMenu=${(e) => e.preventDefault()}>
    <div class="pal-in"><${Icon} n="search" size=${17} />
      <input ref=${input} value=${q} placeholder="Search files, folders and programs" aria-label="Search" spellcheck="false" autocomplete="off" onInput=${(e) => setQ(e.currentTarget.value)} onKeyDown=${onKey} /></div>
    <div class="pal-list" ref=${list} role="listbox">
      ${error && html`<div class="pal-sec">${error}</div>`}
      ${rows.map((r, i) => html`${r.sec && r.sec !== rows[i - 1]?.sec ? html`<div class="pal-sec">${r.sec}</div>` : null}
        <div key=${r.key} role="option" aria-selected=${i === sel} class=${cls('pal-item', i === sel && 'on')} onMouseMove=${(e) => hover(e, i)} onMouseDown=${(e) => e.preventDefault()} onClick=${(e) => run(r, e.ctrlKey)}>
          ${r.type === 'app' ? html`<img src="/icon.png" width="20" height="20" alt="" /><div class="pal-t"><b>Open RSExplorer</b></div><kbd>Ctrl O</kbd>`
            : r.type === 'program' ? html`<img class="appi" src=${`/api/thumb?path=${encodeURIComponent(r.a.path)}&size=64`} width="20" height="20" alt="" /><div class="pal-t"><b dir="auto">${r.a.name}</b></div>`
            : r.e ? html`<${EntryIcon} e=${r.e} size=${20} /><div class="pal-t"><b dir="auto">${r.e.name}</b><span dir="auto">${parentPath(r.e.path)}</span></div><em>${r.note || ''}</em>`
            : html`<${FolderIcon} size=${20} name=${baseName(r.path)} /><div class="pal-t"><b dir="auto">${baseName(r.path) || r.path}</b><span dir="auto">${parentPath(r.path)}</span></div>`}
        </div>`)}
    </div>
    <div class="pal-foot"><span><kbd>↑</kbd><kbd>↓</kbd> move</span><span><kbd>Enter</kbd> open</span><span><kbd>Ctrl</kbd>+<kbd>Enter</kbd> show in folder</span><span><kbd>Shift</kbd>+<kbd>Enter</kbd> all results</span><span><kbd>Esc</kbd> close</span></div>
  </div>`;
}
