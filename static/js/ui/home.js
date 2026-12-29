import { html, useEffect, useState } from '/vendor/preact.js';
import { app } from '../state/app.js';
import { useEmit } from '../lib/store.js';
import { get } from '../lib/api.js';
import { Icon, FolderIcon, EntryIcon } from '../lib/icons.js';
import { baseName, cls, fmtBytes, parentPath, relTime } from '../lib/util.js';
import { entryMenu } from '../state/commands.js';

export function HomeView({ pane }) {
  useEmit(app);
  const [recent, setRecent] = useState(null);
  useEffect(() => {
    if (!app.roots.length) { setRecent([]); return; }
    get('/api/search', { sort: 'mtime', dir: 'desc', kind: 'file', limit: 10 }).then((r) => setRecent(r.entries)).catch(() => setRecent([]));
  }, [app.roots.length, pane.rev]);
  const frequent = [...(app.settings.recents || [])].sort((a, b) => b.c * 0.6 + b.t / 1e12 - (a.c * 0.6 + a.t / 1e12)).slice(0, 8);
  const hour = new Date().getHours();
  return html`<div class="page home">
    <header class="page-h"><h1>${hour < 5 ? 'Late night' : hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening'}</h1>
      <p>Everything on this computer, one keystroke away. Press <kbd>Ctrl K</kbd> to search or jump anywhere.</p></header>

    <section class="blk"><h2>Drives</h2>
      <div class="drives">${app.drives.map((d) => {
        const used = d.total - d.free, pct = Math.round((used / d.total) * 100);
        return html`<button class="drive" key=${d.mount} onClick=${() => app.go(d.mount)} onContextMenu=${(e) => { e.preventDefault(); app.showMenu(e.clientX, e.clientY, [
          { label: 'Open', icon: 'folder', onClick: () => app.go(d.mount) }, { label: 'Open in new tab', icon: 'plus', onClick: () => app.newTab(d.mount, { activate: false }) },
          { label: 'Storage breakdown', icon: 'pie', onClick: () => pane.showView('usage', true, d.mount) }, { label: 'Index for search', icon: 'database', onClick: () => app.startIndex([d.mount]) }]); }}>
          <${Icon} n="drive" size=${26} class="drive-i" />
          <div class="drive-b"><b>${d.name && d.name !== d.mount ? d.name : d.mount}</b><span>${d.mount} · ${d.fs}</span>
            <div class=${cls('bar', pct > 90 && 'full')}><i style=${{ width: `${pct}%` }}></i></div>
            <small>${fmtBytes(d.free)} free of ${fmtBytes(d.total)}</small></div></button>`;
      })}</div></section>

    <section class="blk"><h2>Folders</h2>
      <div class="tiles">${app.places.map((p) => html`<button class="tile" key=${p.path} onClick=${() => app.go(p.path)} onAuxClick=${(e) => e.button === 1 && app.newTab(p.path, { activate: false })}>
        <${FolderIcon} size=${34} name=${p.name} /><span>${p.name}</span></button>`)}</div></section>

    ${frequent.length > 0 && html`<section class="blk"><h2>Frequent folders</h2>
      <div class="list-cards">${frequent.map((r) => html`<button class="lc" key=${r.p} onClick=${() => app.go(r.p)} title=${r.p}>
        <${FolderIcon} size=${22} /><div><b dir="auto">${baseName(r.p) || r.p}</b><span class="mono">${parentPath(r.p) || ''}</span></div><em>${relTime(r.t / 1000)}</em></button>`)}</div></section>`}

    ${recent && recent.length > 0 && html`<section class="blk"><h2>Recently changed files</h2>
      <div class="list-cards">${recent.map((e) => html`<button class="lc" key=${e.path} title=${e.path} onClick=${() => app.go(parentPath(e.path), { select: e.path })}
        onDblClick=${() => app.ops.open(e)} onContextMenu=${(ev) => { ev.preventDefault(); pane.setSelection(new Set()); app.showMenu(ev.clientX, ev.clientY, [{ label: 'Open', icon: 'external', onClick: () => app.ops.open(e) }, { label: 'Show in folder', icon: 'folder', onClick: () => app.go(parentPath(e.path), { select: e.path }) }, { label: 'Copy path', icon: 'link', onClick: () => app.ops.copyPath([e]) }]); }}>
        <${EntryIcon} e=${e} size=${22} /><div><b dir="auto">${e.name}</b><span class="mono">${parentPath(e.path)}</span></div><em>${relTime(e.mtime)}</em></button>`)}</div></section>`}
    ${app.roots.length === 0 && html`<section class="blk callout"><${Icon} n="database" size=${20} /><div><b>Make search instant</b>
      <span>Index a folder and every file in it becomes searchable by name in milliseconds — and unlocks the storage analyzer and duplicate finder.</span></div>
      <button class="btn primary" onClick=${() => app.home && app.startIndex([app.home])}>Index your home folder</button></section>`}
  </div>`;
}
