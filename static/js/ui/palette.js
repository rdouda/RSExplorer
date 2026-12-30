import { html, useEffect, useMemo, useRef, useState } from '/vendor/preact.js';
import { app } from '../state/app.js';
import { useEmit } from '../lib/store.js';
import { get, thumbUrl } from '../lib/api.js';
import { Icon, EntryIcon, FolderIcon, previewKind, typeName } from '../lib/icons.js';
import { baseName, cls, debounce, fmtBytes, fmtDate, parentPath, plural, samePath } from '../lib/util.js';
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
  const turn = useRef(0);
  const [info, setInfo] = useState(null);
  useEffect(() => input.current?.focus(), []);

  const cmdMode = q.startsWith('>');
  const query = cmdMode ? q.slice(1).trim() : q.trim();
  const pathLike = /^([a-zA-Z]:[\\/]|[\\/]|~|%[^%\\/]+%)/.test(query);

  const search = useMemo(() => debounce(async (text) => {
    if (!text || text.length < 2) { setFiles([]); setBusy(false); return; }
    const mine = ++turn.current;
    try { const r = await get('/api/search', { q: text, limit: 40 }); if (mine === turn.current) { setFiles(r.entries); setInfo(r); } } catch (_) { setFiles([]); }
    if (mine === turn.current) setBusy(false);
  }, 45), []);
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
    const cmds = COMMANDS.filter((c) => c.title).map((c) => ({ c, f: fuzzy(query, c.title) })).filter((x) => x.f && x.f.score > query.length * 5 && (query || cmdMode)).sort((a, b) => b.f.score - a.f.score);
    if (cmdMode) { (query ? cmds : COMMANDS.map((c) => ({ c, f: { score: 0, idx: [] } }))).forEach((x) => out.push({ type: 'cmd', ...x })); return out; }
    if (!query) {
      folders.slice(0, 9).forEach((f) => out.push({ type: 'dir', f, idx: [] }));
      COMMANDS.filter((c) => ['newTab', 'search', 'overview', 'cleanup', 'settings', 'toggleHidden'].includes(c.id)).forEach((c) => out.push({ type: 'cmd', c, f: { idx: [] } }));
      return out;
    }
    const dirs = folders.map((f) => ({ f, m: fuzzy(query, f.name) })).filter((x) => x.m && x.m.score > query.length * 5).sort((a, b) => b.m.score - a.m.score).slice(0, 4);
    const apps = query.length > 1 ? app.apps.map((a) => ({ a, m: fuzzy(query, a.name) })).filter((x) => x.m && x.m.score > query.length * 7).sort((a, b) => b.m.score - a.m.score).slice(0, 3) : [];
    dirs.forEach((x) => out.push({ type: 'dir', f: x.f, idx: x.m.idx }));
    apps.forEach((x) => out.push({ type: 'app', a: x.a, idx: x.m.idx }));
    files.forEach((e) => { if (e.ext !== 'lnk' && !(e.isDir && dirs.some((d) => samePath(d.f.path, e.path)))) out.push({ type: 'file', e }); });
    cmds.slice(0, 4).forEach((x) => out.push({ type: 'cmd', ...x }));
    return out;
  }, [query, cmdMode, pathLike, files, folders, app.apps]);

  useEffect(() => setAt(0), [query]);
  useEffect(() => { list.current?.querySelector('.on')?.scrollIntoView({ block: 'nearest' }); }, [at, results]);

  const run = async (r, { newTab = false } = {}) => {
    app.closePalette();
    if (!r) return;
    if (r.type === 'path') {
      try { const m = await get('/api/file/meta', { path: r.path }); if (m.isDir) app.go(m.path, { newTab }); else app.go(m.parent, { select: m.path, newTab }); }
      catch (_) { app.toast(`“${r.path}” was not found`, { kind: 'error' }); }
    } else if (r.type === 'dir') app.go(r.f.path, { newTab });
    else if (r.type === 'app') app.ops.open({ path: r.a.path, isDir: false }, { outside: true });
    else if (r.type === 'file') { if (r.e.isDir) app.go(r.e.path, { newTab }); else if (newTab) app.go(parentPath(r.e.path), { select: r.e.path }); else app.ops.open(r.e, { list: files.filter((x) => !x.isDir) }); }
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

  const heading = (r) => ({ dir: query ? 'Folders' : 'Go to', app: 'Programs', cmd: 'Commands', file: 'Files' }[r?.type]);
  const section = (i) => { const h = heading(results[i]); return h && h !== heading(results[i - 1]) ? html`<div class="pal-sec">${h}${h === 'Files' && info ? html`<em>${plural(info.total, 'match', 'matches')} in ${info.tookMs} ms</em>` : null}</div>` : null; };
  const sel = results[at];
  const peek = sel?.type === 'file' ? sel.e : null;
  const hint = (text, tip) => html`<button class="chipb" title=${tip} onClick=${() => { setQ((q ? `${q.trim()} ` : '') + text + ' '); input.current?.focus(); }}>${text}</button>`;

  return html`<div class="scrim pal-scrim" onMouseDown=${(e) => { if (e.target === e.currentTarget) app.closePalette(); }}>
    <div class=${cls('pal', peek && 'wide')} role="dialog" aria-label="Command palette">
      <div class="pal-in"><${Icon} n="search" size=${17} />
        <input ref=${input} value=${q} placeholder="Search files, programs and folders. Type > for commands" spellcheck="false" autocomplete="off" onInput=${(e) => setQ(e.currentTarget.value)} onKeyDown=${onKey} />
        ${busy && html`<span class="spin"></span>`}</div>
      ${!query && !cmdMode && html`<div class="pal-hints"><span>Narrow it down:</span>${hint('type:video', 'image, video, audio, doc, archive, folder…')}${hint('modified:today', 'today, week, month, 3d, 2w…')}${hint('size:>100mb', 'Bigger than. Use < for smaller')}${hint('.pdf', 'Any file extension')}${hint('in:downloads', 'Somewhere below a folder with this name')}</div>`}
      <div class="pal-mid"><div class="pal-list" ref=${list} role="listbox">
        ${results.length === 0 && html`<div class="pal-empty">${busy ? 'Searching…' : app.index?.phase === 'first' ? `Nothing yet. This PC is still being learned (${Math.round(app.index.progress * 100)}%).` : 'No matches'}</div>`}
        ${results.map((r, i) => html`${section(i)}<div key=${i} role="option" aria-selected=${i === at} class=${cls('pal-item', i === at && 'on', r.type === 'cmd' && !isEnabled(r.c) && 'dis')} onMouseMove=${() => at !== i && setAt(i)} onClick=${(ev) => run(r, { newTab: ev.ctrlKey || ev.metaKey })}>
          ${r.type === 'path' ? html`<${Icon} n="compass" size=${18} /><div class="pal-t"><b>Go to <span class="mono">${r.path}</span></b></div>`
            : r.type === 'dir' ? html`<${FolderIcon} size=${20} /><div class="pal-t"><b dir="auto"><${Marked} text=${r.f.name} idx=${r.idx} /></b><span class="mono">${r.f.path}</span></div><em>${r.f.src}</em>`
            : r.type === 'file' ? html`<${EntryIcon} e=${r.e} size=${20} /><div class="pal-t"><b dir="auto">${r.e.name}</b><span dir="auto">${parentPath(r.e.path)}</span></div><em>${r.e.isDir ? '' : fmtBytes(r.e.size)}</em>`
            : r.type === 'app' ? html`<img class="appi" src=${`/api/thumb?path=${encodeURIComponent(r.a.path)}&size=64`} width="20" height="20" alt="" onError=${(x) => { x.currentTarget.style.visibility = 'hidden'; }} /><div class="pal-t"><b dir="auto"><${Marked} text=${r.a.name} idx=${r.idx} /></b></div>`
            : html`<${Icon} n=${r.c.icon || 'sparkles'} size=${17} /><div class="pal-t"><b><${Marked} text=${r.c.title} idx=${r.f.idx} /></b></div>${r.c.keys?.[0] ? html`<kbd>${prettyKey(r.c.keys[0])}</kbd>` : null}`}
        </div>`)}
      </div>
      ${peek && html`<aside class="pal-peek" key=${peek.path}>
        <div class="pp-img">${!peek.isDir && ['image', 'video', 'pdf', 'picture'].includes(previewKind(peek)) ? html`<img src=${thumbUrl(peek, 512)} alt="" onError=${(x) => x.currentTarget.remove()} />` : html`<${EntryIcon} e=${peek} size=${72} />`}</div>
        <b dir="auto">${peek.name}</b><span>${typeName(peek)}${peek.isDir ? (peek.dirSize ? `, ${fmtBytes(peek.dirSize)}` : '') : `, ${fmtBytes(peek.size)}`}</span><span>Changed ${fmtDate(peek.mtime)}</span></aside>`}</div>
      <div class="pal-foot"><span><kbd>↑</kbd><kbd>↓</kbd> move</span><span><kbd>Enter</kbd> open</span><span><kbd>Ctrl</kbd>+<kbd>Enter</kbd> ${peek && !peek.isDir ? 'show in folder' : 'new tab'}</span><span><kbd>Shift</kbd>+<kbd>Enter</kbd> all results and filters</span></div>
    </div>
  </div>`;
}
