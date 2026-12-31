import { html, useState } from '/vendor/preact.js';
import { app } from '../state/app.js';
import { useEmit } from '../lib/store.js';
import { Icon, FolderIcon } from '../lib/icons.js';
import { inApp } from '../lib/native.js';
import { cls } from '../lib/util.js';
import { shortcutOf } from '../state/commands.js';

const VIEW_ICON = { home: 'home', search: 'search', overview: 'layers', usage: 'pie', cleanup: 'sparkles', bin: 'trash' };

function tabMenu(ev, t, side) {
  ev.preventDefault();
  const near = app.groups[side].tabs, split = !!app.paneB;
  app.showMenu(ev.clientX, ev.clientY, [
    { label: 'Duplicate tab', icon: 'copy', onClick: () => app.newTab(t.pane.view === 'browse' ? t.pane.path : null, { side }) },
    { label: split ? 'Move to the other side' : 'Open in split view', icon: 'split', onClick: () => (split ? app.moveTab(t.id, side === 'a' ? 'b' : 'a') : app.splitWith(t.id)) },
    ...(inApp && app.tabs.length > 1 ? [{ label: 'Move to new window', icon: 'external', onClick: () => { app.tabInNewWindow(t); app.closeTab(t.id); } }] : []),
    { type: 'sep' },
    { label: 'Close tab', icon: 'close', onClick: () => app.closeTab(t.id) },
    { label: 'Close other tabs', onClick: () => near.filter((x) => x.id !== t.id).forEach((x) => app.closeTab(x.id)), disabled: near.length < 2 },
  ]);
}

const draggedFolders = () => (app.drag?.paths || []).filter((p) => app.allPanes().some((x) => x.map.get(p)?.isDir));

/** The tabs of one side. Tabs can be dragged along it, to the other side, or out of the window. */
export function TabStrip({ side }) {
  useEmit(app);
  const [over, setOver] = useState(null);      // a dragged file is above this tab
  const [spot, setSpot] = useState(null);      // a dragged tab goes here: { id, after }
  const { tabs } = app.groups[side], front = app.tabOf(side);

  const start = (e, t) => {
    e.dataTransfer.setData('application/x-tab', t.id);
    e.dataTransfer.effectAllowed = 'move';
    const drag = { id: t.id, side, done: false };
    // The browser gives up on a drag when the page changes as it begins.
    setTimeout(() => { app.tabDrag = drag; app.emit(); }, 0);
    app.tabDrag = drag;
  };
  const end = (e, t) => {
    const done = app.tabDrag?.done;
    app.tabDrag = null; setSpot(null); app.emit();
    if (done) return;
    const bar = document.querySelector('.tabbar');
    app.tabInNewWindow(t, 'tearOff', { strip: bar.getBoundingClientRect().bottom, only: app.tabs.length === 1 });
  };
  const place = (e, t) => {
    const r = e.currentTarget.getBoundingClientRect(), after = e.clientX > r.left + r.width / 2;
    if (spot?.id !== t.id || spot.after !== after) setSpot({ id: t.id, after });
  };
  const dropTab = (e) => {
    const d = app.tabDrag, i = spot ? tabs.findIndex((t) => t.id === spot.id) + (spot.after ? 1 : 0) : tabs.length;
    e.preventDefault(); e.stopPropagation();
    d.done = true; setSpot(null);
    // In front of itself or of the next one is where it already is.
    let before = tabs[i]?.id ?? null;
    if (before === d.id) before = tabs[i + 1]?.id ?? null;
    app.moveTab(d.id, side, before);
  };
  const stripOver = (e) => {
    if (app.tabDrag) { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; } else if (draggedFolders().length) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; }
  };
  const stripDrop = (e) => {
    if (app.tabDrag) return dropTab(e);
    const dirs = draggedFolders();
    if (!dirs.length) return;
    e.preventDefault(); e.stopPropagation();
    app.drag = null;
    dirs.forEach((p) => app.newTab(p, { side, activate: p === dirs[0] }));
  };

  return html`<div class="tabs" role="tablist" aria-label=${app.paneB ? (side === 'a' ? 'Tabs on the left' : 'Tabs on the right') : 'Tabs'}
      onDragOver=${stripOver} onDragLeave=${(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setSpot(null); }} onDrop=${stripDrop}>
    ${tabs.map((t) => {
      const p = t.pane;
      return html`<div key=${t.id} role="tab" aria-selected=${t === front} class=${cls('tab', t === front && 'on', over === t.id && 'drop-on', spot?.id === t.id && (spot.after ? 'ins-r' : 'ins-l'))}
        title=${p.path || p.title} onClick=${() => app.selectTab(t.id)} onAuxClick=${(e) => { if (e.button === 1) { e.preventDefault(); app.closeTab(t.id); } }}
        onContextMenu=${(e) => tabMenu(e, t, side)}
        draggable="true" onDragStart=${(e) => start(e, t)} onDragEnd=${(e) => end(e, t)}
        onDragOver=${(e) => { if (app.tabDrag) place(e, t); else if (app.drag && p.view === 'browse') { e.preventDefault(); e.stopPropagation(); setOver(t.id); } }} onDragLeave=${() => setOver(null)}
        onDrop=${(e) => { setOver(null); if (!app.tabDrag && app.drag && p.view === 'browse') { e.preventDefault(); e.stopPropagation(); const paths = app.drag.paths; app.drag = null; app.ops.drop(paths, p.path, e); } }}>
        ${p.view === 'browse' ? html`<${FolderIcon} size=${16} color=${p.data?.label} />` : html`<${Icon} n=${VIEW_ICON[p.view]} size=${15} />`}
        <span class="tab-t">${p.title}</span>
        ${p.loading && html`<span class="spin late" aria-hidden="true"></span>`}
        <button class="tab-x" title="Close tab" aria-label="Close tab" onClick=${(e) => { e.stopPropagation(); app.closeTab(t.id); }}><${Icon} n="close" size=${12} /></button>
      </div>`;
    })}
    <button class="tb new-tab" title=${`New tab (${shortcutOf('newTab')})`} aria-label="New tab" onClick=${() => { const p = front.pane; app.newTab(p.view === 'browse' ? p.path : null, { side }); }}><${Icon} n="plus" /></button>
  </div>`;
}

/** While a tab is dragged: where on this pane it can be dropped. The middle of an unsplit window
    stays free, dropping there opens a new window as before. */
export function TabDrop({ side }) {
  const [on, setOn] = useState(null);
  const d = app.tabDrag;
  if (!d) return null;
  const zones = app.paneB ? (d.side === side ? [] : [['all', side, 'Move the tab here']]) : [['left', 'a', 'Split left'], ['right', 'b', 'Split right']];
  return zones.map(([where, to, label]) => html`<div key=${where} class=${cls('tab-drop', where, on === where && 'on')}
    onDragOver=${(e) => { e.preventDefault(); e.stopPropagation(); e.dataTransfer.dropEffect = 'move'; if (on !== where) setOn(where); }} onDragLeave=${() => setOn(null)}
    onDrop=${(e) => { e.preventDefault(); e.stopPropagation(); setOn(null); d.done = true; app.splitWith(d.id, to); }}><span><${Icon} n="split" size=${16} />${label}</span></div>`);
}
