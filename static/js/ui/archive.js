import { html, useEffect, useMemo, useRef, useState } from '/vendor/preact.js';
import { app } from '../state/app.js';
import { get } from '../lib/api.js';
import { Icon, FileIcon, FolderIcon } from '../lib/icons.js';
import { cls, fmtBytes, fmtDate, plural } from '../lib/util.js';

const clean = (n) => n.replace(/^(\.?\/)+/, '').replace(/\/+$/, '');

/** Folder path → what is directly inside. Archives often leave the folders themselves out. */
function treeOf(entries) {
  const dirs = new Map([['', new Map()]]);
  const folder = (path) => {
    if (dirs.has(path)) return dirs.get(path);
    const at = path.lastIndexOf('/'), up = folder(at < 0 ? '' : path.slice(0, at)), name = path.slice(at + 1);
    const kids = new Map();
    dirs.set(path, kids);
    up.set(`${name}/`, { name, path, isDir: true, size: 0, files: 0 });
    return kids;
  };
  for (const x of entries) {
    const path = clean(x.name);
    if (!path) continue;
    if (x.isDir) { folder(path); continue; }
    const at = path.lastIndexOf('/'), dir = at < 0 ? '' : path.slice(0, at), name = path.slice(at + 1);
    folder(dir).set(name, { ...x, name, path, ext: name.includes('.') ? name.split('.').pop().toLowerCase() : '' });
    // Folders show what is below them.
    for (let d = dir; d;) {
      const i = d.lastIndexOf('/'), up = i < 0 ? '' : d.slice(0, i);
      const f = dirs.get(up).get(`${d.slice(i + 1)}/`);
      f.size += x.size || 0; f.files++;
      d = up;
    }
  }
  return dirs;
}

const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const SHOWN = 2000;

/** Looks inside an archive like a folder. Files open from here; nothing is unpacked before that. */
export function ArchiveView({ e }) {
  const from = app.quickLook?.dir;
  const [st, setSt] = useState({ loading: true });
  const [dir, setDir] = useState(from || '');
  const [cur, setCur] = useState(null);
  const [busy, setBusy] = useState(false);
  const list = useRef(null);

  useEffect(() => {
    let dead = false;
    get('/api/archive/list', { path: e.path }).then((data) => !dead && setSt({ data })).catch((x) => !dead && setSt({ error: x.message }));
    return () => { dead = true; };
  }, [e.path]);
  const tree = useMemo(() => treeOf(st.data?.entries || []), [st.data]);
  const at = tree.has(dir) ? dir : '';
  const rows = useMemo(() => [...tree.get(at).values()].sort((a, b) => !!b.isDir - !!a.isDir || byName.compare(a.name, b.name)), [tree, at]);
  const go = (to, select = null) => { setDir(to); setCur(select); if (list.current) list.current.scrollTop = 0; };
  const up = () => { if (at) go(at.includes('/') ? at.slice(0, at.lastIndexOf('/')) : '', at); };

  const open = async (r) => {
    if (r.isDir) return go(r.path);
    if (r.locked) return app.toast('This file is protected with a password, which RSExplorer cannot open yet', { kind: 'error' });
    if (busy) return;
    setBusy(true);
    await app.ops.openInArchive(e, r, at);
    setBusy(false);
  };
  useEffect(() => { if (st.data) list.current?.focus(); }, [st.data]);
  useEffect(() => { list.current?.querySelector('.on')?.scrollIntoView({ block: 'nearest' }); }, [cur, at]);

  const key = (ev) => {
    const i = rows.findIndex((r) => r.path === cur);
    const to = { ArrowDown: Math.min(i + 1, rows.length - 1), ArrowUp: Math.max(i - 1, 0), Home: 0, End: rows.length - 1 }[ev.key];
    if (to !== undefined) { if (rows[to]) setCur(rows[to].path); }
    else if (ev.key === 'Enter') { if (rows[i]) open(rows[i]); }
    else if (ev.key === 'Backspace' || ev.key === 'ArrowLeft') up();
    else return;
    ev.preventDefault(); ev.stopPropagation();
  };

  if (st.loading) return html`<div class="pv-state"><span class="spin"></span><p>Reading the archive…</p></div>`;
  if (st.error) return html`<div class="pv-state"><${FileIcon} ext=${e.ext} size=${72} /><p>${st.error}</p></div>`;
  const sel = rows.find((r) => r.path === cur);
  const parts = at ? at.split('/') : [];
  const files = st.data.entries.filter((x) => !x.isDir).length;
  return html`<div class="av">
    <div class="av-bar">
      <button class="tb" title="Up (Backspace)" aria-label="Up" disabled=${!at} onClick=${up}><${Icon} n="up" /></button>
      <div class="av-path"><button onClick=${() => go('')}>${e.name}</button>${parts.map((p, i) => html`<${Icon} n="chevR" size=${12} /><button onClick=${() => go(parts.slice(0, i + 1).join('/'))} dir="auto">${p}</button>`)}</div>
      ${busy && html`<span class="spin"></span>`}
      <button class="btn sm" disabled=${!sel} onClick=${() => app.ops.extract(e.path, sel.path)}>Extract selected</button>
      <button class="btn sm primary" onClick=${() => app.ops.extract(e.path)}><${Icon} n="extract" size=${14} /> Extract all</button>
    </div>
    <div class="av-list" ref=${list} tabIndex="0" role="listbox" aria-label=${`Contents of ${e.name}`} onKeyDown=${key}>
      ${rows.length === 0 && html`<p class="pv-note">This folder is empty.</p>`}
      ${rows.slice(0, SHOWN).map((r) => html`<div key=${r.path + (r.isDir ? '/' : '')} role="option" aria-selected=${r.path === cur} class=${cls('av-row', r.path === cur && 'on')}
        onClick=${() => setCur(r.path)} onDblClick=${() => open(r)}>
        ${r.isDir ? html`<${FolderIcon} size=${18} name=${r.name} />` : html`<${FileIcon} ext=${r.ext} size=${18} />`}
        <span class="ell" dir="auto" title=${r.name}>${r.name}</span>${r.locked && html`<${Icon} n="lock" size=${13} />`}
        <em>${r.isDir ? plural(r.files, 'file') : r.mtime ? fmtDate(r.mtime) : ''}</em><em class="sz">${r.size == null ? '' : fmtBytes(r.size)}</em></div>`)}
      ${rows.length > SHOWN && html`<p class="pv-note">and ${(rows.length - SHOWN).toLocaleString()} more. Extract the archive to see them all.</p>`}
    </div>
    <div class="av-foot">${plural(files, 'file')}${st.data.truncated ? ' so far. The archive is too large to list completely.' : ''}</div>
  </div>`;
}
