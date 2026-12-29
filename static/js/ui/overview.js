import { html, useEffect, useState } from '/vendor/preact.js';
import { app } from '../state/app.js';
import { useEmit } from '../lib/store.js';
import { get } from '../lib/api.js';
import { Icon, FolderIcon } from '../lib/icons.js';
import { cls, fmtBytes, parentPath, plural, relTime } from '../lib/util.js';
import { folderNodeMenu } from '../state/commands.js';
import { KindBar, KindTable, gColor } from './charts.js';
import { FileRows } from './home.js';

const signed = (n) => `${n < 0 ? '−' : '+'}${fmtBytes(Math.abs(n))}`;

/** What the clean-up page would find, without making anybody go there first. */
function Reclaim({ pane }) {
  const c = app.cleanup.data;
  useEffect(() => { app.loadCleanup({ quiet: true }); }, []);
  const safe = c ? c.safe.reduce((n, x) => n + x.size, 0) + c.bin.size : 0;
  const more = c ? c.review.reduce((n, x) => n + x.size, 0) : 0;
  return html`<button class="stat act" onClick=${() => pane.showView('cleanup')}><span>Can be freed safely</span><b>${c ? fmtBytes(safe) : html`<span class="spin"></span>`}</b><small>${c ? (more ? `${fmtBytes(more)} more to look through` : 'Caches and the Recycle Bin') : 'Checking…'}</small></button>`;
}

function Growth({ g }) {
  if (!g) return html`<p class="hint">From tomorrow on, this shows which folders grew and by how much.</p>`;
  if (!g.folders.length) return html`<p class="hint">No folder changed by more than 100 MB in ${plural(g.days, 'day')}.</p>`;
  return html`<div class="frows">${g.folders.map((f) => html`<button class="lc" key=${f.path} title=${f.path} onClick=${() => app.pane.showView('usage', true, f.path)}>
    <${Icon} n="trendUp" size=${18} class=${f.delta < 0 ? 'down' : 'grew'} /><div><b dir="auto">${f.name}</b><span dir="auto">${parentPath(f.path)}</span></div><em class="num">${signed(f.delta)}</em></button>`)}</div>`;
}

export function OverviewView({ pane }) {
  useEmit(app);
  const [o, setO] = useState(null);
  const ix = app.index;
  const step = ix ? (ix.phase === 'first' ? Math.floor(ix.progress * 12) : ix.finishedAt) : 0;
  useEffect(() => { let dead = false; get('/api/analyze/overview').then((r) => !dead && setO(r)).catch((e) => app.toast(e.message, { kind: 'error' })); return () => { dead = true; }; }, [step]);
  if (!o || !ix) return html`<div class="page"><div class="empty rel"><span class="spin"></span></div></div>`;

  const total = o.drives.reduce((n, d) => n + d.total, 0), free = o.drives.reduce((n, d) => n + d.free, 0);
  const biggest = o.folders[0]?.size || 1;
  const old = o.ages[3], known = o.ages.reduce((n, a) => n + a.size, 0) || 1;
  const why = { game: 'Paused while a full-screen app runs.', battery: 'Paused to save battery.', user: 'Paused.' }[ix.resting];
  return html`<div class="page">
    <header class="page-h row-h"><div><h1>Overview</h1><p>${why || (ix.phase === 'first' ? `Still learning this PC, ${Math.round(ix.progress * 100)}% done. Numbers grow as it goes.` : `${plural(ix.files, 'file')}, kept up to date in the background.`)}</p></div>
      ${(app.indexBusy || ix.paused) && html`<button class="btn" onClick=${() => app.pauseIndex(!ix.paused)}><${Icon} n=${ix.paused ? 'play' : 'pause'} size=${13} /> ${ix.paused ? 'Resume' : 'Pause'}</button>`}</header>

    <div class="stats">
      <div class="stat"><span>Free space</span><b>${fmtBytes(free)}</b><small>of ${fmtBytes(total)} on ${plural(o.drives.length, 'drive')}</small></div>
      <${Reclaim} pane=${pane} />
      <div class="stat"><span>${o.growth ? `Change in ${plural(o.growth.days, 'day')}` : 'Change over time'}</span><b>${o.growth ? signed(o.growth.total) : 'Soon'}</b><small>${o.growth ? 'Net, across all folders' : 'Needs one more day'}</small></div>
      <div class="stat"><span>Not touched in 2 years</span><b>${fmtBytes(old.size)}</b><small>${Math.round((old.size / known) * 100)}% of your files by size</small></div>
    </div>

    <section class="blk"><h2>Drives</h2>${o.drives.map((d) => html`<div class="dv" key=${d.mount}>
      <button class="dv-h" onClick=${() => pane.showView('usage', true, d.mount)}><b>${d.mount.slice(0, 2)}</b><span>${fmtBytes(d.total - d.free)} used</span><em class=${cls(d.free / d.total < 0.08 && 'low')}>${fmtBytes(d.free)} free${d.free / d.total < 0.08 ? ', almost full' : ''}</em></button>
      <${KindBar} kinds=${d.kinds} total=${d.total} tall extra=${d.system > 0 ? [{ g: 'system', label: ix.phase === 'first' ? 'Windows and files not seen yet' : 'Windows and protected files', size: d.system }] : []} /></div>`)}
      <${KindTable} kinds=${o.kinds} onPick=${(p) => pane.openSearch({ kind: p.g === 'app' ? 'exe' : p.g, sort: 'size', sortKey: 'size', sortDir: -1, scope: 'all', base: null, run: true })} /></section>

    <div class="cols">
      <section class="blk"><h2>Biggest folders</h2><div class="frows">${o.folders.map((f) => html`<button class="lc" key=${f.path} title=${f.path} onClick=${() => pane.showView('usage', true, f.path)}
        onContextMenu=${(e) => { e.preventDefault(); app.showMenu(e.clientX, e.clientY, folderNodeMenu(f.path, f.name)); }}>
        <${FolderIcon} size=${22} /><div><b dir="auto">${f.name}</b><span dir="auto">${parentPath(f.path)}</span><div class="bar"><i style=${{ width: `${(f.size / biggest) * 100}%`, background: gColor(f.group) }}></i></div></div><em class="num">${fmtBytes(f.size)}</em></button>`)}</div></section>
      <section class="blk"><h2>Your biggest files</h2><${FileRows} items=${o.largest} value=${(e) => fmtBytes(e.size)} /></section>
      <section class="blk"><h2>What grew${o.growth ? ` in ${plural(o.growth.days, 'day')}` : ''}</h2><${Growth} g=${o.growth} /></section>
      <section class="blk"><h2>New on this PC</h2><${FileRows} items=${o.recent} value=${(e) => relTime(e.mtime)} /></section>
    </div>
  </div>`;
}
