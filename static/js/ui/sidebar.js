import { html, useEffect, useState } from '/vendor/preact.js';
import { app } from '../state/app.js';
import { useEmit } from '../lib/store.js';
import { Icon, FolderIcon, LABELS, labelName } from '../lib/icons.js';
import { baseName, cls, driveName, fmtBytes, samePath } from '../lib/util.js';
import { folderNodeMenu, runCommand } from '../state/commands.js';
import { RECENT_MORE, RECENT_TOP, whichOne } from '../lib/recents.js';

function dropHandlers(path, setDrop) {
  return {
    onDragOver: (e) => { if (app.drag || e.dataTransfer.types.includes('Files')) { e.preventDefault(); e.dataTransfer.dropEffect = e.ctrlKey || !app.drag ? 'copy' : 'move'; setDrop(path); } },
    onDragLeave: () => setDrop(null),
    onDrop: (e) => {
      setDrop(null);
      e.preventDefault(); e.stopPropagation();
      if (app.drag) { const paths = app.drag.paths; app.drag = null; app.ops.drop(paths, path, e); }
      else if (e.dataTransfer.types.includes('Files')) app.ops.dropFiles(e, path);
    },
  };
}

/** `top` is the entry of the section this node hangs below: the user's folder or a drive. */
function Node({ path, name, top = path, depth = 0, icon, drive, hasChildren = true, hidden, root }) {
  useEmit(app);
  const [drop, setDrop] = useState(false);
  const pane = app.pane;
  const open = app.isOpen(top, path);
  const kids = app.tree.kids.get(path);
  const loading = app.tree.loading.has(path);
  const at = app.treeFocus();
  const here = at && at.top === top && samePath(at.path, path);
  useEffect(() => { if (open && !kids && !loading) app.loadKids(path); }, [open, kids, loading]);
  const toggle = () => app.toggleExpand(top, path);
  const visibleKids = kids?.filter((d) => app.settings.showHidden || !d.hidden);
  return html`<div class="tn" role="treeitem" aria-expanded=${hasChildren ? open : undefined}>
    <div class=${cls('tn-row', here && (at.exact ? 'on' : 'near'), drop && 'drop-on', hidden && 'is-hidden')} style=${{ paddingLeft: `${8 + depth * 14}px` }}
      onClick=${() => app.go(path)} onAuxClick=${(e) => { if (e.button === 1) { e.preventDefault(); app.newTab(path, { activate: false }); } }}
      onContextMenu=${(e) => { e.preventDefault(); app.showMenu(e.clientX, e.clientY, folderNodeMenu(path, name, { pinned: app.isPinned(path), root })); }}
      onDblClick=${() => hasChildren && toggle()} title=${path} ...${dropHandlers(path, (v) => setDrop(!!v))}>
      <button class=${cls('tn-chev', !hasChildren && 'none')} tabIndex="-1" aria-label=${open ? 'Collapse' : 'Expand'} onClick=${(e) => { e.stopPropagation(); toggle(); }} onDblClick=${(e) => e.stopPropagation()}>
        ${loading ? html`<span class="spin sm"></span>` : html`<${Icon} n=${open ? 'chevD' : 'chevR'} size=${12} />`}</button>
      ${icon || html`<${FolderIcon} size=${18} name=${name} />`}
      <span class="tn-name" dir="auto">${name}</span>
    </div>
    ${drive && html`<div class="drive-bar" style=${{ marginLeft: `${34 + depth * 14}px` }} title=${`${fmtBytes(drive.free)} free of ${fmtBytes(drive.total)}`}><i style=${{ width: `${Math.round((1 - drive.free / drive.total) * 100)}%` }} class=${(1 - drive.free / drive.total) > 0.9 ? 'full' : ''}></i></div>`}
    ${open && visibleKids && html`<div role="group">${visibleKids.map((d) => html`<${Node} key=${d.path} path=${d.path} name=${d.name} top=${top} depth=${depth + 1} hasChildren=${d.hasChildren} hidden=${d.hidden} />`)}</div>`}
  </div>`;
}

/** Says where a folder is when another one in the list has the same name. */
function Which({ path, paths }) {
  const where = whichOne(path, paths);
  return where ? html`<small class="tn-in" dir="auto">${where}</small>` : null;
}

function Pinned() {
  useEmit(app);
  const [over, setOver] = useState(null);
  const pins = app.settings.pins || [];
  const pane = app.pane;
  const onDropSection = (e) => {
    if (e.dataTransfer.types.includes('application/x-pin')) return;
    if (app.drag) {
      e.preventDefault();
      const dirs = app.drag.paths.filter((p) => pane.map.get(p)?.isDir);
      dirs.forEach((p) => app.pin(p, baseName(p)));
      app.drag = null;
    }
  };
  return html`<section class="side-sec" onDragOver=${(e) => { if (app.drag) e.preventDefault(); }} onDrop=${onDropSection}>
    <h4>Pinned</h4>
    ${pins.length === 0 && html`<p class="side-hint">Drag a folder here, or press ${'Ctrl+Shift+D'}.</p>`}
    ${pins.map((p, i) => html`<div key=${p.path} class=${cls('tn-row pin', pane.cwd && samePath(pane.cwd, p.path) && 'on', over === i && 'drop-on')} style=${{ paddingLeft: '10px' }}
      draggable="true" onDragStart=${(e) => { e.dataTransfer.setData('application/x-pin', String(i)); e.dataTransfer.effectAllowed = 'move'; }}
      onClick=${() => app.go(p.path)} onAuxClick=${(e) => { if (e.button === 1) { e.preventDefault(); app.newTab(p.path, { activate: false }); } }}
      onContextMenu=${(e) => { e.preventDefault(); app.showMenu(e.clientX, e.clientY, folderNodeMenu(p.path, p.name, { pinned: true })); }} title=${p.path}
      onDragOver=${(e) => { if (e.dataTransfer.types.includes('application/x-pin') || app.drag) { e.preventDefault(); setOver(i); } }} onDragLeave=${() => setOver(null)}
      onDrop=${(e) => {
        setOver(null);
        const from = e.dataTransfer.getData('application/x-pin');
        e.preventDefault(); e.stopPropagation();
        if (from !== '') app.movePin(+from, i);
        else if (app.drag) { const paths = app.drag.paths; app.drag = null; app.ops.drop(paths, p.path, e); }
      }}>
      <${FolderIcon} size=${18} name=${p.name} /><span class="tn-name" dir="auto">${p.name}</span><${Which} path=${p.path} paths=${pins.map((x) => x.path)} />
    </div>`)}
  </section>`;
}

/** Folders opened lately, a few or some more when expanded. */
function Recent() {
  useEmit(app);
  const pane = app.pane;
  const all = (app.settings.recents || []).filter((r) => app.isRecent(r)).slice(0, RECENT_TOP + RECENT_MORE);
  const open = app.settings.recentsOpen;
  const list = open ? all : all.slice(0, RECENT_TOP);
  if (!list.length) return null;
  const paths = list.map((r) => r.p);
  return html`<section class="side-sec">
    <h4>Recent</h4>
    ${list.map((r) => { const name = baseName(r.p) || r.p; return html`<div key=${r.p} class=${cls('tn-row pin', pane.cwd && samePath(pane.cwd, r.p) && 'on')} style=${{ paddingLeft: '10px' }}
      onClick=${() => app.go(r.p)} onAuxClick=${(e) => { if (e.button === 1) { e.preventDefault(); app.newTab(r.p, { activate: false }); } }}
      onContextMenu=${(e) => { e.preventDefault(); app.showMenu(e.clientX, e.clientY, folderNodeMenu(r.p, name)); }} title=${r.p}>
      <${FolderIcon} size=${18} name=${name} /><span class="tn-name" dir="auto">${name}</span><${Which} path=${r.p} paths=${paths} />
    </div>`; })}
    ${all.length > RECENT_TOP && html`<button class="side-more" aria-expanded=${!!open} onClick=${() => app.setSettings({ recentsOpen: !open })}>
      <${Icon} n=${open ? 'chevD' : 'chevR'} size=${12} />${open ? 'Show less' : `Show ${all.length - RECENT_TOP} more`}</button>`}
  </section>`;
}

function Labels() {
  const pane = app.pane;
  const open = (init) => pane.openSearch({ ...init, scope: 'all', base: pane.cwd, run: true });
  return html`<section class="side-sec">
    <h4>Labels</h4>
    <div class="lbl-row">
      <button class="lbl-btn star" title="Starred items" onClick=${() => open({ star: true })}><${Icon} n="star" size=${14} fill=${true} /></button>
      ${LABELS.map((c) => html`<button key=${c} class="lbl-btn" title=${`${labelName(c)} items`} style=${{ '--c': `var(--lbl-${c})` }} onClick=${() => open({ label: c })}><i></i></button>`)}
    </div>
  </section>`;
}

export function Sidebar() {
  useEmit(app, app.pane);
  const pane = app.pane;
  const [binDrop, setBinDrop] = useState(false);
  const nav = (id, label, icon, run, on, more = {}) => html`<button class=${cls('nav-item', on && 'on', more.over && 'drop-on')} onClick=${run} ...${more.on}><${Icon} n=${icon} size=${16} />${label}</button>`;
  return html`<aside class="side" aria-label="Sidebar">
    <nav class="side-nav">
      ${nav('home', 'This PC', 'home', () => pane.showHome(), pane.view === 'home')}
      ${nav('overview', 'Overview', 'layers', () => pane.showView('overview'), pane.view === 'overview')}
      ${nav('usage', 'Storage', 'pie', () => pane.showView('usage', true, pane.view === 'browse' ? pane.path : null), pane.view === 'usage')}
      ${nav('cleanup', 'Cleanup', 'sparkles', () => pane.showView('cleanup'), pane.view === 'cleanup')}
      ${nav('bin', app.ops.trashName, 'trash', () => pane.showView('bin'), pane.view === 'bin', { over: binDrop, on: {
        onDragOver: (e) => { if (app.drag) { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; setBinDrop(true); } },
        onDragLeave: () => setBinDrop(false),
        onDrop: (e) => { setBinDrop(false); if (app.drag) { e.preventDefault(); const { paths } = app.drag; app.drag = null; app.ops.remove(paths); } },
      } })}
    </nav>
    <div class="side-scroll" role="tree">
      <${Pinned} />
      <${Recent} />
      <section class="side-sec">
        <h4>This PC</h4>
        ${app.home && html`<${Node} path=${app.home} name=${baseName(app.home) || 'Home'} root icon=${html`<${Icon} n="home" size=${17} class="tn-ico" />`} />`}
        ${app.drives.map((d) => html`<${Node} key=${d.mount} path=${d.mount} name=${driveName(d)} root drive=${d}
          icon=${html`<${Icon} n=${d.removable ? 'usb' : 'drive'} size=${17} class="tn-ico" />`} />`)}
      </section>
      <${Labels} />
    </div>
    <div class="side-foot">
      <button class="tb" title="Settings (Ctrl+,)" aria-label="Settings" onClick=${() => runCommand('settings')}><${Icon} n="sliders" /></button>
      <button class="tb" title="Keyboard shortcuts (?)" aria-label="Keyboard shortcuts" onClick=${() => runCommand('shortcuts')}><${Icon} n="keyboard" /></button>
      <button class="tb" title=${app.isDark ? 'Switch to light' : 'Switch to dark'} aria-label="Switch between light and dark" onClick=${() => app.setSettings({ theme: app.isDark ? 'light' : 'dark' })}><${Icon} n=${app.isDark ? 'sun' : 'moon'} /></button>
    </div>
  </aside>`;
}
