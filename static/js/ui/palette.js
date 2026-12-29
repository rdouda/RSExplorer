import { html, useEffect, useMemo, useRef, useState } from '/vendor/preact.js';
import { app } from '../state/app.js';
import { useEmit } from '../lib/store.js';
import { get } from '../lib/api.js';
import { Icon, EntryIcon, FolderIcon } from '../lib/icons.js';
import { baseName, cls, debounce, parentPath, samePath } from '../lib/util.js';
import { COMMANDS, isEnabled, prettyKey } from '../state/commands.js';
import { fuzzy, marks } from '../lib/fuzzy.js';

const Marked = ({ text, idx }) => html`${marks(text, idx).map((m) => (m.hit ? html`<mark>${m.t}</mark>` : m.t))}`;

export function Palette() {
  useEmit(app);
  if (!app.palette) return null;
  return html`<${PaletteInner} />`;
}

function PaletteInner() {
  const [q, setQ] = useState(app.palette.mode || '');
  const [files, setFiles] = useState([]);
  const [busy, setBusy] = useState(false);
  const [at, setAt] = useState(0);
  const input = useRef(null);
  const list = useRef(null);
  useEffect(() => input.current?.focus(), []);

  const cmdMode = q.startsWith('>');
  const query = cmdMode ? q.slice(1).trim() : q.trim();
  const pathLike = /^([a-zA-Z]:[\\/]|[\\/]|~)/.test(query);

  const search = useMemo(() => debounce(async (text) => {
    if (!text || text.length < 2) { setFiles([]); setBusy(false); return; }
    try { setFiles((await get('/api/search', { q: text, limit: 30 })).entries); } catch (_) { setFiles([]); }
    setBusy(false);
  }, 140), []);
  useEffect(() => { if (cmdMode || pathLike) { setFiles([]); return; } setBusy(!!query); search(query); }, [query, cmdMode]);

  const folders = useMemo(() => {
    const seen = new Set(), out = [];
    const add = (path, name, src) => { if (!path || seen.has(path.toLowerCase())) return; seen.add(path.toLowerCase()); out.push({ path, name: name || baseName(path) || path, src }); };
    (app.settings.pins || []).forEach((p) => add(p.path, p.name, 'Pinned'));
    app.places.forEach((p) => add(p.path, p.name, 'Place'));
    app.drives.forEach((d) => add(d.mount, d.name || d.mount, 'Drive'));
    [...(app.settings.recents || [])].sort((a, b) => b.t - a.t).forEach((r) => add(r.p, null, 'Recent'));
    return out;
  }, []);

  const results = useMemo(() => {
    const out = [];
    if (pathLike) { out.push({ type: 'path', path: query.replace(/^~/, app.home || '~') }); return out; }
    const cmds = COMMANDS.filter((c) => c.title).map((c) => ({ c, f: fuzzy(query, c.title) })).filter((x) => x.f && (query || cmdMode)).sort((a, b) => b.f.score - a.f.score);
    if (cmdMode) { (query ? cmds : COMMANDS.map((c) => ({ c, f: { score: 0, idx: [] } }))).forEach((x) => out.push({ type: 'cmd', ...x })); return out; }
    if (!query) {
      folders.slice(0, 9).forEach((f) => out.push({ type: 'dir', f, idx: [] }));
      COMMANDS.filter((c) => ['newTab', 'search', 'overview', 'cleanup', 'settings', 'toggleHidden'].includes(c.id)).forEach((c) => out.push({ type: 'cmd', c, f: { idx: [] } }));
      return out;
    }
    const dirs = folders.map((f) => ({ f, m: fuzzy(query, f.name) })).filter((x) => x.m).sort((a, b) => b.m.score - a.m.score).slice(0, 5);
    dirs.forEach((x) => out.push({ type: 'dir', f: x.f, idx: x.m.idx }));
    cmds.slice(0, 5).forEach((x) => out.push({ type: 'cmd', ...x }));
    files.forEach((e) => { if (!(e.isDir && dirs.some((d) => samePath(d.f.path, e.path)))) out.push({ type: 'file', e }); });
    return out;
  }, [query, cmdMode, pathLike, files, folders]);

  useEffect(() => setAt(0), [query]);
  useEffect(() => { list.current?.querySelector('.on')?.scrollIntoView({ block: 'nearest' }); }, [at, results]);

  const run = async (r, { newTab = false } = {}) => {
    app.closePalette();
    if (!r) return;
    if (r.type === 'path') {
      try { const m = await get('/api/file/meta', { path: r.path }); if (m.isDir) app.go(m.path, { newTab }); else app.go(m.parent, { select: m.path, newTab }); }
      catch (_) { app.toast(`“${r.path}” was not found`, { kind: 'error' }); }
    } else if (r.type === 'dir') app.go(r.f.path, { newTab });
    else if (r.type === 'file') { if (r.e.isDir) app.go(r.e.path, { newTab }); else app.go(parentPath(r.e.path), { select: r.e.path, newTab }); }
    else if (r.type === 'cmd') setTimeout(() => isEnabled(r.c) ? r.c.run() : app.toast(`“${r.c.title}” isn’t available right now`), 0);
  };

  const onKey = (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setAt((i) => Math.min(results.length - 1, i + 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setAt((i) => Math.max(0, i - 1)); }
    else if (e.key === 'Enter') {
      e.preventDefault();
      if (e.shiftKey && query && !cmdMode) { app.closePalette(); app.pane.openSearch({ q: query, scope: 'all', base: app.pane.cwd, run: true }); }
      else run(results[at], { newTab: e.ctrlKey || e.metaKey });
    } else if (e.key === 'Escape') { e.preventDefault(); app.closePalette(); }
  };

  const section = (i) => {
    const r = results[i], p = results[i - 1];
    if (!r) return null;
    const label = r.type === 'dir' ? (query ? 'Folders' : 'Go to') : r.type === 'cmd' ? 'Commands' : r.type === 'file' ? 'Files' : '';
    const prev = p ? (p.type === 'dir' ? (query ? 'Folders' : 'Go to') : p.type === 'cmd' ? 'Commands' : p.type === 'file' ? 'Files' : '') : null;
    return label && label !== prev ? html`<div class="pal-sec">${label}</div>` : null;
  };

  return html`<div class="scrim pal-scrim" onMouseDown=${(e) => { if (e.target === e.currentTarget) app.closePalette(); }}>
    <div class="pal" role="dialog" aria-label="Command palette">
      <div class="pal-in"><${Icon} n="search" size=${17} />
        <input ref=${input} value=${q} placeholder="Search files, jump to a folder, or run a command (type > for commands)" spellcheck="false" autocomplete="off" onInput=${(e) => setQ(e.currentTarget.value)} onKeyDown=${onKey} />
        ${busy && html`<span class="spin"></span>`}</div>
      <div class="pal-list" ref=${list} role="listbox">
        ${results.length === 0 && html`<div class="pal-empty">${busy ? 'Searching…' : app.roots.length || !query ? 'No matches' : 'No matches. Index a folder to search files by name.'}</div>`}
        ${results.map((r, i) => html`${section(i)}<div key=${i} role="option" aria-selected=${i === at} class=${cls('pal-item', i === at && 'on', r.type === 'cmd' && !isEnabled(r.c) && 'dis')} onMouseMove=${() => at !== i && setAt(i)} onClick=${(ev) => run(r, { newTab: ev.ctrlKey || ev.metaKey })}>
          ${r.type === 'path' ? html`<${Icon} n="compass" size=${18} /><div class="pal-t"><b>Go to <span class="mono">${r.path}</span></b></div>`
            : r.type === 'dir' ? html`<${FolderIcon} size=${20} /><div class="pal-t"><b dir="auto"><${Marked} text=${r.f.name} idx=${r.idx} /></b><span class="mono">${r.f.path}</span></div><em>${r.f.src}</em>`
            : r.type === 'file' ? html`<${EntryIcon} e=${r.e} size=${20} /><div class="pal-t"><b dir="auto">${r.e.name}</b><span class="mono">${parentPath(r.e.path)}</span></div>`
            : html`<${Icon} n=${r.c.icon || 'sparkles'} size=${17} /><div class="pal-t"><b><${Marked} text=${r.c.title} idx=${r.f.idx} /></b></div>${r.c.keys?.[0] ? html`<kbd>${prettyKey(r.c.keys[0])}</kbd>` : null}`}
        </div>`)}
      </div>
      <div class="pal-foot"><span><kbd>↑</kbd><kbd>↓</kbd> move</span><span><kbd>Enter</kbd> open</span><span><kbd>Ctrl</kbd>+<kbd>Enter</kbd> new tab</span><span><kbd>Shift</kbd>+<kbd>Enter</kbd> all results</span></div>
    </div>
  </div>`;
}
