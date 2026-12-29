import { html, useEffect, useMemo, useState } from '/vendor/preact.js';
import { app } from '../state/app.js';
import { useEmit } from '../lib/store.js';
import { get } from '../lib/api.js';
import { Icon, EntryIcon, FolderIcon, KIND_LABEL, KIND_ORDER, kindOfExt, kindExts } from '../lib/icons.js';
import { cls, fmtBytes, fmtDate, parentPath, plural, relTime } from '../lib/util.js';

function FileList({ items, pane, showSize, showDate }) {
  return html`<div class="ov-files">${items.map((e) => html`<button class="lc" key=${e.path} title=${e.path} onClick=${() => app.go(parentPath(e.path), { select: e.path })} onDblClick=${() => app.ops.open(e)}
    onContextMenu=${(ev) => { ev.preventDefault(); app.showMenu(ev.clientX, ev.clientY, [{ label: 'Open', icon: 'external', onClick: () => app.ops.open(e) }, { label: 'Show in folder', icon: 'folder', onClick: () => app.go(parentPath(e.path), { select: e.path }) }, { label: 'Copy path', icon: 'link', onClick: () => app.ops.copyPath([e]) }]); }}>
    <${EntryIcon} e=${e} size=${22} /><div><b dir="auto">${e.name}</b><span class="mono">${parentPath(e.path)}</span></div><em>${showSize ? fmtBytes(e.size) : relTime(e.mtime)}</em></button>`)}</div>`;
}

export function OverviewView({ pane }) {
  useEmit(app);
  const [st, setSt] = useState(null);
  const idx = app.indexStatus;
  useEffect(() => { if (app.roots.length) get('/api/stats').then(setSt).catch(() => setSt(null)); else setSt(null); }, [app.roots.length, idx?.finishedAt]);

  const kinds = useMemo(() => {
    const m = new Map();
    for (const x of app.extensions) {
      const k = kindOfExt(x.ext);
      const r = m.get(k) || { k, count: 0, size: 0 };
      r.count += x.count; r.size += x.size; m.set(k, r);
    }
    return [...m.values()].sort((a, b) => b.size - a.size);
  }, [app.extensions]);
  const totalSize = kinds.reduce((n, r) => n + r.size, 0) || 1;
  const maxAge = st ? Math.max(1, ...st.ages.map((a) => a.count)) : 1;

  if (!app.roots.length) {
    return html`<div class="page"><header class="page-h"><h1>Overview</h1><p>A picture of everything you’ve indexed.</p></header>
      <section class="blk callout"><${Icon} n="database" size=${22} /><div><b>Nothing is indexed yet</b><span>Add a folder or a whole drive. Indexing only reads names, sizes and dates; the first run takes a few seconds per 100,000 files.</span></div>
      <button class="btn primary" onClick=${() => app.startIndex([pane.cwd || app.home])}>Index ${pane.cwd ? 'current folder' : 'home folder'}</button></section>
      <section class="blk"><h2>Or pick a drive</h2><div class="tiles">${app.drives.map((d) => html`<button class="tile" key=${d.mount} onClick=${() => app.startIndex([d.mount])}><${Icon} n="drive" size=${22} /><span>${d.mount}</span></button>`)}</div></section></div>`;
  }
  const files = app.roots.reduce((n, r) => n + r.fileCount, 0);
  return html`<div class="page">
    <header class="page-h row-h"><div><h1>Overview</h1><p>${plural(files, 'file')} across ${plural(app.roots.length, 'indexed location')}, ${fmtBytes(app.roots.reduce((n, r) => n + r.totalSize, 0))} in total.</p></div>
      <div class="hbtns">${idx?.running ? html`<span class="st-chip"><span class="spin"></span>Indexing ${idx.scanned.toLocaleString()} items</span>` : null}
        <button class="btn" onClick=${() => app.startIndex(app.roots.map((r) => r.path))} disabled=${idx?.running}><${Icon} n="refresh" /> Refresh all</button>
        <button class="btn primary" onClick=${() => { const p = pane.cwd; if (p) app.startIndex([p]); else app.toast('Open a folder first, then add it here.'); }}><${Icon} n="plus" /> Add current folder</button></div></header>

    <section class="blk"><h2>Indexed locations</h2>
      <div class="ix-roots">${app.roots.map((r) => html`<div class="ix-root" key=${r.path}><${FolderIcon} size=${24} />
        <div><b class="mono" title=${r.path}>${r.path}</b><span>${plural(r.fileCount, 'file')} · ${fmtBytes(r.totalSize)} · updated ${relTime(r.indexedAt)}</span></div>
        <button class="btn sm" onClick=${() => app.go(r.path)}>Open</button><button class="btn sm" onClick=${() => pane.showView('usage', true, r.path)}>Storage</button>
        <button class="btn sm" disabled=${idx?.running} onClick=${() => app.startIndex([r.path])}>Refresh</button><button class="btn sm danger-o" onClick=${() => app.removeRoot(r.path)}>Remove</button></div>`)}</div></section>

    <section class="blk"><h2>What’s taking the space</h2>
      <div class="stack" role="img" aria-label="Storage by file type">${kinds.map((r) => html`<i key=${r.k} title=${`${KIND_LABEL[r.k]}: ${fmtBytes(r.size)}`} style=${{ flex: Math.max(r.size, totalSize * 0.004), background: `var(--c-${r.k})` }}></i>`)}</div>
      <div class="legend">${kinds.slice(0, 10).map((r) => html`<button key=${r.k} class="lg" onClick=${() => pane.openSearch({ kind: r.k, scope: 'all', base: pane.cwd, run: true })}>
        <i style=${{ background: `var(--c-${r.k})` }}></i><span>${KIND_LABEL[r.k]}</span><b>${fmtBytes(r.size)}</b><em>${r.count.toLocaleString()} files · ${Math.round((r.size / totalSize) * 100)}%</em></button>`)}</div></section>

    ${st && html`<div class="ov-two">
      <section class="blk"><h2>When files were last changed</h2><div class="ages">${st.ages.map((a) => html`<div class="age"><span>${a.label}</span><div class="bar"><i style=${{ width: `${(a.count / maxAge) * 100}%` }}></i></div><em>${a.count.toLocaleString()} · ${fmtBytes(a.size)}</em></div>`)}</div></section>
      <section class="blk"><h2>Biggest files</h2><${FileList} items=${st.largest.slice(0, 8)} pane=${pane} showSize /></section></div>
      <section class="blk"><h2>Recently modified</h2><${FileList} items=${st.recent} pane=${pane} /></section>`}
  </div>`;
}
