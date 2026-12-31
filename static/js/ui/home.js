import { html, useEffect, useState } from '/vendor/preact.js';
import { app } from '../state/app.js';
import { useEmit } from '../lib/store.js';
import { get } from '../lib/api.js';
import { Icon, FolderIcon, EntryIcon } from '../lib/icons.js';
import { baseName, cls, driveName, fmtBytes, parentPath, relTime } from '../lib/util.js';
import { folderNodeMenu } from '../state/commands.js';

export function fileMenu(ev, e) {
  ev.preventDefault();
  app.showMenu(ev.clientX, ev.clientY, [
    { label: 'Open', icon: 'external', onClick: () => app.ops.open(e) },
    { label: 'Open in default program', icon: 'app', onClick: () => app.ops.open(e, { outside: true }) },
    { label: 'Show in folder', icon: 'folder', onClick: () => app.go(parentPath(e.path), { select: e.path }) },
    { label: 'Copy', icon: 'copy', onClick: () => app.ops.copy([e.path]) },
    { label: 'Copy path', icon: 'link', onClick: () => app.ops.copyPath([e]) },
  ]);
}

export function FileRows({ items, value }) {
  return html`<div class="frows">${items.map((e) => html`<button class="lc" key=${e.path} title=${e.path} onClick=${() => app.ops.open(e, { list: items })} onContextMenu=${(ev) => fileMenu(ev, e)}>
    <${EntryIcon} e=${e} size=${22} /><div><b dir="auto">${e.name}</b><span dir="auto">${parentPath(e.path)}</span></div><em>${value(e)}</em>
    <span class="tb go" role="button" title="Show in folder" onClick=${(ev) => { ev.stopPropagation(); app.go(parentPath(e.path), { select: e.path }); }}><${Icon} n="folder" size=${14} /></span></button>`)}</div>`;
}

// What the page showed last, so a new one starts with it instead of filling up bit by bit.
let last = { opened: [], changed: [] };

export function HomeView({ pane }) {
  useEmit(app);
  const [opened, setOpened] = useState(last.opened);
  const [changed, setChanged] = useState(last.changed);
  const files = app.index?.files || 0;
  useEffect(() => { get('/api/recent').then((r) => { last = { opened: r.entries.slice(0, 8), changed: r.new }; setOpened(last.opened); setChanged(last.changed); }).catch(() => {}); }, [pane.rev, app.quickLook === null, files > 0, app.index?.phase]);
  const score = (r) => r.c * 0.5 ** ((Date.now() - r.t) / (14 * 864e5));
  const frequent = [...(app.settings.recents || [])].filter((r) => parentPath(r.p)).sort((a, b) => score(b) - score(a)).slice(0, 8);
  return html`<div class="page home">
    <button class="hero" onClick=${() => app.openPalette()}><${Icon} n="search" size=${20} /><span>${files ? `Search ${files.toLocaleString()} files on this PC` : 'Search this PC'}</span><kbd>Ctrl K</kbd></button>

    <section class="blk"><div class="drives">${app.drives.map((d) => {
      const used = d.total - d.free, pct = Math.round((used / d.total) * 100), m = d.mount.replace(/[\\/]+$/, '') || d.mount;
      return html`<button class="drive" key=${d.mount} onClick=${() => app.go(d.mount)} onAuxClick=${(e) => e.button === 1 && app.newTab(d.mount, { activate: false })}
        onContextMenu=${(e) => { e.preventDefault(); app.showMenu(e.clientX, e.clientY, folderNodeMenu(d.mount, d.name || m, { root: true })); }}>
        <${Icon} n=${d.removable ? 'usb' : 'drive'} size=${26} class="drive-i" />
        <div class="drive-b"><b>${driveName(d)}</b>
          <div class=${cls('bar', pct > 90 && 'full')}><i style=${{ width: `${pct}%` }}></i></div>
          <small>${fmtBytes(d.free)} free of ${fmtBytes(d.total)}</small></div></button>`;
    })}</div></section>

    <section class="blk"><h2>Your folders</h2>
      <div class="tiles">${app.places.map((p) => html`<button class="tile" key=${p.path} title=${p.path} onClick=${() => app.go(p.path)} onAuxClick=${(e) => e.button === 1 && app.newTab(p.path, { activate: false })}
        onContextMenu=${(e) => { e.preventDefault(); app.showMenu(e.clientX, e.clientY, folderNodeMenu(p.path, p.name, { pinned: app.isPinned(p.path) })); }}>
        <${FolderIcon} size=${32} name=${p.name} /><span>${p.name}</span></button>`)}</div></section>

    <div class="cols">
      ${opened.length > 0 && html`<section class="blk"><h2>Opened lately</h2><${FileRows} items=${opened} value=${(e) => relTime(e.opened)} /></section>`}
      ${changed.length > 0 && html`<section class="blk"><h2>New on this PC</h2><${FileRows} items=${changed} value=${(e) => relTime(e.mtime)} /></section>`}
      ${frequent.length > 0 && html`<section class="blk"><h2>Folders you use most</h2><div class="frows">${frequent.map((r) => html`<button class="lc" key=${r.p} title=${r.p} onClick=${() => app.go(r.p)}
        onContextMenu=${(e) => { e.preventDefault(); app.showMenu(e.clientX, e.clientY, folderNodeMenu(r.p, baseName(r.p), { pinned: app.isPinned(r.p) })); }}>
        <${FolderIcon} size=${22} /><div><b dir="auto">${baseName(r.p) || r.p}</b><span dir="auto">${parentPath(r.p) || ''}</span></div><em>${relTime(r.t / 1000)}</em></button>`)}</div></section>`}
    </div>
  </div>`;
}
