import { html, useEffect, useState } from '/vendor/preact.js';
import { app } from '../state/app.js';
import { get, post } from '../lib/api.js';
import { Icon, FileIcon, FolderIcon } from '../lib/icons.js';
import { baseName, cls, fmtBytes, joinPath, parentPath, plural, relTime } from '../lib/util.js';

const PAGE = 200;

/** What was deleted: put it back, or remove it for good. */
export function BinView({ pane }) {
  const [items, setItems] = useState(null);
  const [error, setError] = useState(null);
  const [pick, setPick] = useState(new Set());
  const [q, setQ] = useState('');
  const [max, setMax] = useState(PAGE);
  const [busy, setBusy] = useState(false);
  const name = app.ops.trashName;

  useEffect(() => {
    let dead = false;
    get('/api/bin').then((r) => {
      if (dead) return;
      setItems(r.items); setError(null);
      const here = new Set(r.items.map((i) => i.id));
      setPick((s) => new Set([...s].filter((id) => here.has(id))));
    }).catch((e) => { if (!dead) setError(e.message); });
    return () => { dead = true; };
  }, [pane.rev]);

  const low = q.trim().toLowerCase();
  const list = (items || []).filter((i) => !low || i.name.toLowerCase().includes(low) || i.from.toLowerCase().includes(low));
  // Only what the filter shows is acted on.
  const picked = list.filter((i) => pick.has(i.id));
  const total = (l) => l.reduce((n, i) => n + (i.size || 0), 0);
  const flip = (id) => setPick((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const what = (l) => (l.length === 1 ? `“${l[0].name}”` : plural(l.length, 'item'));

  const act = async (run) => {
    setBusy(true);
    try { await run(); } catch (e) { app.toast(e.message, { kind: 'error' }); }
    setBusy(false);
    app.cleanup.at = 0;
    app.ops.afterChange();
  };
  const restore = (l) => act(async () => {
    const r = await post('/api/bin/restore', { ids: l.map((i) => i.id) });
    if (r.errors.length) app.toast(`${r.errors[0]}${r.errors.length > 1 ? ` (and ${r.errors.length - 1} more)` : ''}`, { kind: 'error' });
    const [first] = r.restored;
    if (first) app.toast(`Restored ${r.restored.length === 1 ? `“${baseName(first)}”` : plural(r.restored.length, 'item')}`, { kind: 'ok', action: { label: 'Show', run: () => app.go(parentPath(first), { select: first }) } });
  });
  const purge = async (l) => {
    if (!(await app.confirm({ title: 'Delete permanently?', message: `${what(l)} will be deleted for good. This cannot be undone.`, confirm: 'Delete permanently', danger: true }))) return;
    act(async () => { await post('/api/bin/purge', { ids: l.map((i) => i.id) }); app.toast(`Deleted ${what(l)}`, { kind: 'ok' }); });
  };
  const empty = async () => {
    if (!(await app.confirm({ title: `Empty the ${name}?`, message: `${plural(items.length, 'item')}, ${fmtBytes(total(items))}, will be deleted for good. This cannot be undone.`, confirm: `Empty ${name}`, danger: true }))) return;
    act(async () => { await post('/api/bin/empty'); app.toast(`The ${name} is empty`, { kind: 'ok' }); });
  };
  const menu = (ev, i) => {
    ev.preventDefault();
    const l = pick.has(i.id) && picked.length ? picked : [i];
    app.showMenu(ev.clientX, ev.clientY, [
      { label: 'Restore', icon: 'undo', onClick: () => restore(l) },
      { label: 'Open the folder it was in', icon: 'folder', disabled: l.length > 1, onClick: () => app.go(i.from) },
      { type: 'sep' },
      { label: 'Delete permanently', icon: 'trash', danger: true, onClick: () => purge(l) },
    ]);
  };

  return html`<div class="page bin">
    <header class="page-h"><h1>${name}</h1><p>${items ? (items.length ? `${plural(items.length, 'item')}, ${fmtBytes(total(items))}` : 'Nothing in here') : 'Reading…'}</p></header>
    ${error && html`<div class="cl-done"><${Icon} n="alert" size=${18} /> ${error}</div>`}
    ${items?.length > 0 && html`<div class="bin-bar">
      <label class="chk"><input type="checkbox" aria-label="Select all" checked=${list.length > 0 && picked.length === list.length} onChange=${(e) => setPick(e.currentTarget.checked ? new Set(list.map((i) => i.id)) : new Set())} />${picked.length ? `${picked.length} selected` : 'Select all'}</label>
      <input class="fld" value=${q} placeholder="Filter by name or folder" aria-label="Filter" spellcheck="false" onInput=${(e) => { setQ(e.currentTarget.value); setMax(PAGE); }} />
      <span class="grow"></span>
      <button class="btn sm" disabled=${!picked.length || busy} onClick=${() => restore(picked)}><${Icon} n="undo" size=${14} /> Restore</button>
      <button class="btn sm" disabled=${!picked.length || busy} onClick=${() => purge(picked)}><${Icon} n="close" size=${14} /> Delete permanently</button>
      <button class="btn sm danger" disabled=${busy} onClick=${empty}><${Icon} n="trash" size=${14} /> Empty ${name}</button></div>
    ${list.length === 0 && html`<p class="hint">Nothing matches “${q}”.</p>`}
    <div class="cl-files">${list.slice(0, max).map((i) => html`<label key=${i.id} class=${cls('cl-file', pick.has(i.id) && 'picked')} title=${joinPath(i.from, i.name)} onContextMenu=${(ev) => menu(ev, i)}>
      <input type="checkbox" checked=${pick.has(i.id)} onChange=${() => flip(i.id)} />
      ${i.isDir ? html`<${FolderIcon} size=${24} />` : html`<${FileIcon} ext=${i.ext} size=${24} />`}
      <div><b dir="auto">${i.name}</b><span dir="auto">${i.from}</span></div>
      <em>${relTime(i.deleted)}</em><em class="n">${i.size === null ? '' : fmtBytes(i.size)}</em></label>`)}</div>
    ${list.length > max && html`<button class="btn sm bin-more" onClick=${() => setMax(max + PAGE)}>Show more</button>`}`}
  </div>`;
}
