import { html, useEffect, useRef, useState } from '/vendor/preact.js';
import { app } from '../state/app.js';
import { useEmit } from '../lib/store.js';
import { Icon } from '../lib/icons.js';
import { TabStrip } from './tabs.js';
import { get } from '../lib/api.js';
import { inApp, native } from '../lib/native.js';
import { baseName, clamp, cls, debounce, driveName, fmtBytes, pathSegments, plural, samePath, parentPath } from '../lib/util.js';
import { byId, isEnabled, shortcutOf } from '../state/commands.js';

/* ------------------------------- small controls ------------------------------ */

export function Tip(title, id) { const k = id ? shortcutOf(id) : ''; return k ? `${title} (${k})` : title; }

export function CmdBtn({ id, label, text, on, class: c }) {
  const cmd = byId[id];
  const dis = !isEnabled(cmd);
  return html`<button class=${cls('tb', c, on && 'on', dis && 'dis')} title=${Tip(label || cmd.title, id)} aria-label=${label || cmd.title}
    disabled=${dis} onClick=${() => cmd.run()}><${Icon} n=${cmd.icon} />${text && html`<span>${text}</span>`}</button>`;
}

/* ----------------------------------- title bar --------------------------------- */

function TabBar() {
  useEmit(app);
  // Split, each side carries its own tabs and the title bar only says where you are.
  return html`<header class="tabbar">
    <div class="brand" title="RSExplorer"><img src="/icon.png" width="18" height="18" alt="" draggable=${false} /></div>
    ${app.paneB ? html`<span class="tabbar-title">${app.pane.title}</span>` : html`<${TabStrip} side="a" />`}
    <div class="tabbar-drag"></div>
    ${inApp && html`<${WindowButtons} />`}
  </header>`;
}

/** Minimise, maximise and close. The top edge resizes the window; the other three are native. */
function WindowButtons() {
  const max = app.maximized;
  const edge = (e) => (ev) => { if (ev.button === 0) { ev.preventDefault(); native('resize', { edge: e }); } };
  return html`<div class="winbtns">
    <button title="Minimise" aria-label="Minimise" onClick=${() => native('min')}><${Icon} n="winMin" size=${15} /></button>
    <button title=${max ? 'Restore' : 'Maximise'} aria-label=${max ? 'Restore' : 'Maximise'} onClick=${() => native('max')}><${Icon} n=${max ? 'winRestore' : 'winMax'} size=${15} /></button>
    <button class="x" title="Close" aria-label="Close" onClick=${() => app.closeWindow()}><${Icon} n="close" size=${16} /></button>
    ${!max && html`<i class="edge n" onMouseDown=${edge('n')}></i><i class="edge nw" onMouseDown=${edge('nw')}></i><i class="edge ne" onMouseDown=${edge('ne')}></i>`}
  </div>`;
}

/* ---------------------------------- address bar --------------------------------- */

async function siblingsMenu(ev, seg, next) {
  const anchor = ev.currentTarget, r = anchor.getBoundingClientRect();
  if (app.closeMenuOf(anchor)) return;
  try {
    const { dirs } = await get('/api/subdirs', { path: seg.path });
    const list = dirs.filter((d) => app.settings.showHidden || !d.hidden).slice(0, 80);
    app.showMenu(r.left, r.bottom + 4, list.length ? list.map((d) => ({
      label: d.name, folder: true, check: !!next && samePath(next.path, d.path), onClick: () => app.go(d.path),
    })) : [{ label: 'No subfolders', disabled: true }], { maxHeight: 360, anchor });
  } catch (e) { app.toast(e.message, { kind: 'error' }); }
}

function drivesMenu(ev, pane) {
  const anchor = ev.currentTarget, r = anchor.getBoundingClientRect();
  app.showMenu(r.left, r.bottom + 4, app.drives.map((d) => ({
    label: driveName(d), icon: d.removable ? 'usb' : 'drive', check: !!pane.cwd && pane.cwd.toLowerCase().startsWith(d.mount.toLowerCase()), onClick: () => pane.open(d.mount),
  })), { anchor });
}

export function AddressBar({ pane, compact = false }) {
  useEmit(pane);
  const [editing, setEditing] = useState(false);
  const [val, setVal] = useState('');
  const [sugg, setSugg] = useState([]);
  const [idx, setIdx] = useState(-1);
  const input = useRef(null);
  const crumbs = useRef(null);
  const loc = pane.view === 'browse' ? pane.path : pane.view === 'search' ? pane.search?.base : null;

  const begin = () => { setVal(loc || ''); setEditing(true); setSugg([]); setIdx(-1); setTimeout(() => { input.current?.focus(); input.current?.select(); }, 0); };
  useEffect(() => {
    const h = () => { if (app.pane !== pane) return; if (!compact && app.paneB) return; begin(); };
    window.addEventListener('fx:focus-address', h);
    return () => window.removeEventListener('fx:focus-address', h);
  }, [pane, loc, compact]);
  // Long paths show their end; the start fades out only when something is hidden there.
  useEffect(() => { const el = crumbs.current; if (el) { el.scrollLeft = el.scrollWidth; el.classList.toggle('cut', el.scrollLeft > 0); } });

  const fetchSugg = useRef(debounce(async (v) => {
    const out = [];
    try { if (/[\\/]/.test(v)) out.push(...(await get('/api/complete', { path: v })).items.map((i) => ({ ...i, kind: 'dir' }))); } catch (_) { /* ignore */ }
    const low = v.trim().toLowerCase();
    if (low) {
      out.unshift(...app.drives.filter((d) => d.mount.toLowerCase().startsWith(low) || d.name.toLowerCase().startsWith(low)).map((d) => ({ name: driveName(d), path: d.mount, kind: d.removable ? 'usb' : 'drive' })));
      const extra = (app.settings.recents || []).filter((r) => r.p.toLowerCase().includes(low) && !out.some((o) => samePath(o.path, r.p))).slice(0, 5)
        .map((r) => ({ name: baseName(r.p), path: r.p, kind: 'recent' }));
      out.push(...extra);
    }
    setSugg(out.slice(0, 12)); setIdx(-1);
  }, 90)).current;

  const commit = async (value) => {
    const v = value.trim().replace(/^~(?=[\\/]|$)/, app.home || '~');
    setEditing(false);
    if (!v) return;
    try {
      const m = await get('/api/file/meta', { path: v });
      if (m.isDir) pane.open(m.path); else pane.open(m.parent, { select: m.path });
    } catch (e) { app.toast(`“${v}” was not found`, { kind: 'error' }); }
  };

  const onKey = (ev) => {
    ev.stopPropagation();
    if (ev.key === 'Escape') { setEditing(false); return; }
    if (ev.key === 'ArrowDown') { ev.preventDefault(); setIdx((i) => Math.min(sugg.length - 1, i + 1)); return; }
    if (ev.key === 'ArrowUp') { ev.preventDefault(); setIdx((i) => Math.max(-1, i - 1)); return; }
    if (ev.key === 'Tab' && sugg.length) {
      ev.preventDefault();
      const pick = sugg[Math.max(0, idx)];
      const sep = pick.path.includes('\\') ? '\\' : '/';
      setVal(pick.path.endsWith(sep) ? pick.path : pick.path + sep); fetchSugg(pick.path + sep); return;
    }
    if (ev.key === 'Enter') { ev.preventDefault(); commit(idx >= 0 ? sugg[idx].path : val); }
  };

  if (editing) {
    return html`<div class=${cls('addr editing', compact && 'compact')}>
      <${Icon} n="folder" size=${15} class="addr-i" />
      <input ref=${input} class="mono" value=${val} spellcheck="false" autocomplete="off" placeholder="Type a path"
        onInput=${(e) => { setVal(e.currentTarget.value); fetchSugg(e.currentTarget.value); }} onKeyDown=${onKey} onBlur=${() => setTimeout(() => setEditing(false), 120)} />
      ${sugg.length > 0 && html`<ul class="sugg" role="listbox">${sugg.map((s, i) => html`<li key=${s.path} role="option" class=${cls(i === idx && 'on')}
        onMouseDown=${(e) => { e.preventDefault(); commit(s.path); }}>
        <${Icon} n=${{ recent: 'clock', dir: 'folder' }[s.kind] || s.kind} size=${14} /><b>${s.name}</b><span class="mono">${s.path}</span></li>`)}</ul>`}
    </div>`;
  }

  let segs = [];
  let lead = null;
  if (loc) segs = pathSegments(loc);
  else lead = { home: 'This PC', search: 'Search', overview: 'Overview', usage: 'Storage', cleanup: 'Cleanup', bin: app.ops.trashName }[pane.view];

  return html`<div class=${cls('addr', compact && 'compact')} onClick=${(e) => { if (e.target === e.currentTarget || e.target === crumbs.current) begin(); }} title="Click to edit the path">
    <button class="root" title="This PC" onClick=${(e) => { e.stopPropagation(); pane.showHome(); }}><${Icon} n="home" size=${15} /></button>
    <button class="chev" title="Drives" aria-label="Drives" onClick=${(e) => { e.stopPropagation(); drivesMenu(e, pane); }}><${Icon} n="chevR" size=${12} /></button>
    <div class="crumbs" ref=${crumbs}>
      ${lead && html`<span class="crumb-static">${lead}</span>`}
      ${segs.map((s, i) => html`<span class="seg" key=${s.path}>
        <button class=${cls('crumb', i === segs.length - 1 && 'last')} onClick=${(e) => { e.stopPropagation(); pane.open(s.path); }}
          onDragOver=${(e) => { if (app.drag) e.preventDefault(); }} onDrop=${(e) => { if (app.drag) { e.preventDefault(); const p = app.drag.paths; app.drag = null; app.ops.drop(p, s.path, e); } }}>${s.label}</button>
        <button class="chev" title="Subfolders" aria-label=${`Folders in ${s.label}`} onClick=${(e) => { e.stopPropagation(); siblingsMenu(e, s, segs[i + 1]); }}><${Icon} n="chevR" size=${12} /></button></span>`)}
    </div>
  </div>`;
}

/* ------------------------------------ toolbar ------------------------------------ */

function Toolbar() {
  useEmit(app, app.pane);
  const pane = app.pane;
  const f = useRef(null);
  const [tip, setTip] = useState(false);
  useEffect(() => { if (pane.view !== 'browse') setTip(false); }, [pane.view]);
  useEffect(() => {
    const h = () => { f.current?.focus(); f.current?.select(); };
    window.addEventListener('fx:focus-filter', h);
    return () => window.removeEventListener('fx:focus-filter', h);
  }, []);
  const showFilter = pane.view === 'browse';
  return html`<div class="toolbar">
    <div class="nav">
      <${CmdBtn} id="back" /><${CmdBtn} id="forward" /><${CmdBtn} id="up" /><${CmdBtn} id="refresh" />
    </div>
    ${app.paneB ? html`<div class="grow"></div>` : html`<${AddressBar} pane=${pane} />`}
    ${showFilter && html`<div class="filter-box"><label class="filter"><${Icon} n="filter" size=${14} />
      <input ref=${f} value=${pane.filter} placeholder="Filter this folder" spellcheck="false" aria-describedby="filter-tip"
        onFocus=${() => setTip(true)} onBlur=${() => setTip(false)}
        onInput=${(e) => pane.setFilter(e.currentTarget.value)}
        onKeyDown=${(e) => {
          e.stopPropagation();
          if (e.key === 'Escape') { pane.setFilter(''); e.currentTarget.blur(); }
          if (e.key === 'Enter') { e.preventDefault(); pane.searchFromFilter(e.shiftKey ? 'all' : 'here'); }
        }} />
      ${pane.filter && html`<button class="x" aria-label="Clear filter" onClick=${() => { pane.setFilter(''); f.current?.focus(); }}><${Icon} n="close" size=${12} /></button>`}
    </label>
    ${tip && !(pane.filter && !pane.items.length) && html`<div class="filter-tip" id="filter-tip" onMouseDown=${(e) => e.preventDefault()}>
      <button onClick=${() => pane.searchFromFilter('here')}><span>Search subfolders too<small>With filters for type, size, date and contents</small></span><kbd>Enter</kbd></button>
      <button onClick=${() => pane.searchFromFilter('all')}><span>Search the whole PC</span><kbd>Shift Enter</kbd></button></div>`}</div>`}
    <button class="palette-btn" onClick=${() => app.openPalette()} title=${Tip('Search every file on this PC', 'palette')}><${Icon} n="search" size=${14} /><span>Search this PC</span><kbd>${shortcutOf('palette')}</kbd></button>
  </div>`;
}

/* ----------------------------------- command bar --------------------------------- */

function CommandBar() {
  useEmit(app, app.pane);
  const pane = app.pane;
  const s = app.settings;
  const sortMenu = (ev) => {
    const r = ev.currentTarget.getBoundingClientRect();
    const labels = { name: 'Name', mtime: 'Date modified', size: 'Size', type: 'Type', ctime: 'Date created' };
    app.showMenu(r.left, r.bottom + 4, [
      ...Object.entries(labels).map(([k, l]) => ({ label: l, check: pane.sortKey === k, onClick: () => pane.setSort(k, false) })),
      { type: 'sep' },
      { label: 'Ascending', check: pane.sortDir > 0, onClick: () => pane.setSortDir(1) },
      { label: 'Descending', check: pane.sortDir < 0, onClick: () => pane.setSortDir(-1) },
      { type: 'sep' },
      { label: 'Group by', header: true },
      ...['none', 'type', 'mtime', 'size', 'name'].map((g) => ({ label: { none: 'No grouping', type: 'Type', mtime: 'Date modified', size: 'Size', name: 'Name' }[g], check: pane.groupBy === g, onClick: () => pane.setGroup(g) })),
    ], { anchor: ev.currentTarget });
  };
  const newMenu = (ev) => {
    const r = ev.currentTarget.getBoundingClientRect();
    const mk = (id, over = {}) => ({ label: byId[id].title, icon: byId[id].icon, shortcut: shortcutOf(id), disabled: !isEnabled(byId[id]), onClick: byId[id].run, ...over });
    app.showMenu(r.left, r.bottom + 4, [mk('newFolder'), mk('newFile'), mk('newMd'), { type: 'sep' }, mk('upload')], { anchor: ev.currentTarget });
  };
  const inBrowse = pane.view === 'browse';
  if (!inBrowse && pane.view !== 'search') return html`<div class="cmdbar"></div>`;
  return html`<div class="cmdbar">
    <button class=${cls('tb primary', !inBrowse && 'dis')} disabled=${!inBrowse} onClick=${newMenu} title="Create new…"><${Icon} n="plus" /><span>New</span><${Icon} n="chevD" size=${12} class="caret" /></button>
    <span class="vsep"></span>
    <${CmdBtn} id="cut" /><${CmdBtn} id="copy" /><${CmdBtn} id="paste" /><${CmdBtn} id="rename" /><${CmdBtn} id="delete" class="danger" />
    <span class="vsep"></span>
    <${CmdBtn} id="undo" /><${CmdBtn} id="redo" />
    <div class="grow"></div>
    ${inBrowse && html`<button class="tb" onClick=${sortMenu} title="Sort and group"><${Icon} n="sort" /><span>Sort</span><${Icon} n="chevD" size=${12} class="caret" /></button>`}
    ${pane.view === 'browse' || pane.view === 'search' ? html`<div class="seg-ctl" role="group" aria-label="View">
      ${[['details', 'rows', 'Details'], ['compact', 'list', 'Compact list'], ['grid', 'grid', 'Icons']].map(([m, ic, t]) => html`<button class=${cls(pane.viewMode === m && 'on')} title=${Tip(t, 'view' + m[0].toUpperCase() + m.slice(1))} aria-label=${t} aria-pressed=${pane.viewMode === m} onClick=${() => pane.setView(m)}><${Icon} n=${ic} size=${15} /></button>`)}
    </div>` : null}
    ${pane.viewMode === 'grid' && (pane.view === 'browse' || pane.view === 'search') && html`<input class="zoom" type="range" min="56" max="240" value=${s.iconSize} title="Icon size" aria-label="Icon size" onInput=${(e) => app.setSettings({ iconSize: +e.currentTarget.value })} />`}
    <span class="vsep"></span>
    <${CmdBtn} id="toggleHidden" on=${s.showHidden} label=${s.showHidden ? 'Hide hidden files' : 'Show hidden files'} />
    <${CmdBtn} id="split" on=${!!app.paneB} label="Split view" />
    <${CmdBtn} id="toggleSidebar" on=${s.sidebarOpen} label="Sidebar" />
    <${CmdBtn} id="toggleDetails" on=${s.detailsOpen} label="Details pane" />
  </div>`;
}

/* ----------------------------------- status bar --------------------------------- */

function StatusBar() {
  useEmit(app, app.pane);
  const pane = app.pane;
  const sel = pane.selectedEntries();
  const selSize = sel.filter((e) => !e.isDir).reduce((n, e) => n + e.size, 0);
  const jobs = app.activeJobs;
  const cb = app.clipboard;
  let left = '';
  if (pane.view === 'browse' && pane.data) {
    const total = pane.items.length;
    left = pane.filter ? `${plural(total, 'match', 'matches')}` : plural(total, 'item');
    if (sel.length) left += `  ·  ${sel.length} selected${selSize ? ` (${fmtBytes(selSize)})` : ''}`;
    else if (pane.data.totalSize && !pane.filter) left += `  ·  ${fmtBytes(pane.data.totalSize)}`;
  } else if (pane.view === 'search' && pane.search) {
    const s = pane.search;
    left = s.mode === 'content' ? `${plural(s.matches.length, 'match', 'matches')} in ${plural(s.matchedFiles, 'file')}` : `${s.total.toLocaleString()} results${s.totalSize ? `  ·  ${fmtBytes(s.totalSize)}` : ''}${s.tookMs ? `  ·  found in ${s.tookMs} ms` : ''}`;
    if (sel.length) left += `  ·  ${sel.length} selected`;
  }
  const drive = pane.view === 'browse' && app.drives.length ? app.drives.filter((d) => pane.path && pane.path.toLowerCase().startsWith(d.mount.toLowerCase())).sort((a, b) => b.mount.length - a.mount.length)[0] : null;
  return html`<footer class="status">
    <div class="st-left">${left}</div>
    <div class="st-right">
      ${cb && html`<span class="st-chip" title=${cb.paths.join('\n')}><${Icon} n=${cb.mode === 'cut' ? 'cut' : 'copy'} size=${12} />${plural(cb.paths.length, 'item')} ${cb.mode === 'cut' ? 'cut' : 'copied'}</span>`}
      ${drive && html`<span class="st-chip" title=${`${drive.mount} — ${fmtBytes(drive.free)} free of ${fmtBytes(drive.total)}`}><${Icon} n="drive" size=${12} />${fmtBytes(drive.free)} free</span>`}
      <button class=${cls('st-btn', jobs.length && 'busy')} onClick=${() => { app.tasksOpen = !app.tasksOpen; app.emit(); }} title="Background tasks">
        ${jobs.length ? html`<span class="spin"></span>${plural(jobs.length, 'task')}` : html`<${Icon} n="clipboardList" size=${12} />Tasks`}</button>
    </div>
  </footer>`;
}

/* -------------------------------------- splitter -------------------------------- */

/** Between the two sides of a split window. Double-click makes them equal. */
function startPanes(ev) {
  const box = ev.currentTarget.parentElement, r = box.getBoundingClientRect();
  let at = null;
  const move = (m) => { at = clamp((m.clientX - r.left) / r.width, 0.2, 0.8); box.style.setProperty('--at', at); };
  const up = () => { window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); document.body.classList.remove('resizing'); if (at) app.setSettings({ splitAt: at }); };
  document.body.classList.add('resizing');
  window.addEventListener('mousemove', move); window.addEventListener('mouseup', up);
}

export function Splitter({ kind }) {
  const start = (ev) => {
    ev.preventDefault();
    if (kind === 'panes') return startPanes(ev);
    const s = app.settings;
    const x0 = ev.clientX, w0 = kind === 'sidebar' ? s.sidebarW : s.detailsW;
    // The widths are set on `.app`, so that is where the drag has to change them.
    const root = ev.currentTarget.closest('.app');
    let width = null;
    const move = (m) => {
      const dx = m.clientX - x0;
      const w = clamp(kind === 'sidebar' ? w0 + dx : w0 - dx, 180, 560);
      root.style.setProperty(kind === 'sidebar' ? '--side-w' : '--det-w', `${w}px`);
      width = w;
    };
    const up = () => { window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); document.body.classList.remove('resizing'); if (width) app.setSettings(kind === 'sidebar' ? { sidebarW: width } : { detailsW: width }); };
    document.body.classList.add('resizing');
    window.addEventListener('mousemove', move); window.addEventListener('mouseup', up);
  };
  return html`<div class=${'splitter ' + kind} onMouseDown=${start} onDblClick=${() => kind === 'panes' && app.setSettings({ splitAt: 0.5 })} role="separator" aria-orientation="vertical"></div>`;
}

export { TabBar, Toolbar, CommandBar, StatusBar };
