import { html, useEffect, useState } from '/vendor/preact.js';
import { app } from '../state/app.js';
import { useEmit } from '../lib/store.js';
import { get } from '../lib/api.js';
import { Icon, EntryIcon, FileIcon } from '../lib/icons.js';
import { baseName, cls, fmtBytes, fmtDate, parentPath, plural, relTime } from '../lib/util.js';

const SIZES = [[102400, 'Over 100 KB'], [1048576, 'Over 1 MB'], [10485760, 'Over 10 MB'], [104857600, 'Over 100 MB']];
const extOf = (p) => (/\.([^.\\/]+)$/.exec(p)?.[1] || '').toLowerCase();

function Duplicates({ pane }) {
  // Kept in the app, so a scan and its results survive a look at another page.
  const { scope, min, res, running, pick } = app.dups;
  const put = (key) => (v) => { app.dups[key] = typeof v === 'function' ? v(app.dups[key]) : v; app.emit(); };
  const setScope = put('scope'), setMin = put('min'), setRes = put('res'), setRunning = put('running'), setPick = put('pick');
  const job = app.activeJobs.find((j) => j.kind === 'duplicates');

  const scan = async () => {
    setRunning(true); setRes(null); setPick(new Set());
    try {
      const { job: j, result } = await app.job('/api/analyze/duplicates', { scope: scope || undefined, minSize: min }, { silent: true });
      if (j.state === 'error') app.toast(j.error, { kind: 'error' });
      else if (j.state === 'cancelled' && !result.groups?.length) app.toast('Stopped before any duplicates were confirmed');
      else { setRes(result); suggest(result); }
    } catch (e) { app.toast(e.message, { kind: 'error' }); }
    setRunning(false);
  };
  /** One copy always stays: the original in its proper place, not the one in Downloads. */
  const suggest = (r) => setPick(new Set(r.groups.flatMap((g) => g.files.filter((f) => f.suggest).map((f) => f.path))));
  const toggle = (g, p) => setPick((s) => {
    const n = new Set(s);
    if (n.has(p)) n.delete(p);
    else if (g.files.filter((f) => !n.has(f.path)).length > 1) n.add(p);
    else app.toast('One copy has to stay. Untick another one first.');
    return n;
  });
  const freed = res ? res.groups.reduce((n, g) => n + g.files.filter((f) => pick.has(f.path)).length * g.size, 0) : 0;
  const del = async () => {
    const paths = [...pick];
    await app.ops.remove(paths);
    // Only drop what is really gone (the user may have said no, or a file was locked).
    const left = await Promise.all(paths.map((p) => get('/api/file/meta', { path: p }).then(() => p).catch(() => null)));
    const gone = new Set(paths.filter((p) => !left.includes(p)));
    setRes((r) => { const groups = r.groups.map((g) => ({ ...g, files: g.files.filter((f) => !gone.has(f.path)) })).filter((g) => g.files.length > 1); return { ...r, groups, totalGroups: groups.length, wasted: groups.reduce((n, g) => n + g.size * (g.files.length - 1), 0) }; });
    setPick(new Set());
  };
  const reading = job && job.bytesTotal > 0;
  const pct = !job ? 0 : reading ? Math.round((job.bytesDone / job.bytesTotal) * 100) : job.total ? Math.round((job.done / job.total) * 100) : 0;

  return html`<div class="cl-tab">
    <div class="cl-bar">
      <label>Look in <select class="fld pick" value=${scope} onChange=${(e) => setScope(e.currentTarget.value)}><option value="">Whole PC</option>${app.drives.map((d) => html`<option value=${d.mount}>${d.mount}</option>`)}${(app.settings.pins || []).map((p) => html`<option value=${p.path}>${p.name}</option>`)}</select></label>
      <label>Files <select class="fld pick" value=${min} onChange=${(e) => setMin(+e.currentTarget.value)}>${SIZES.map(([v, l]) => html`<option value=${v}>${l}</option>`)}</select></label>
      <button class="btn primary" disabled=${running} onClick=${scan}><${Icon} n="sparkles" /> ${running ? 'Scanning…' : res ? 'Scan again' : 'Find duplicates'}</button>
    </div>
    ${running && html`<div class="cl-prog"><div class="bar"><i style=${{ width: `${pct}%` }} class=${pct ? '' : 'ind'}></i></div><span>${!job ? 'Starting…' : reading ? `Comparing contents, ${fmtBytes(job.bytesDone)} of ${fmtBytes(job.bytesTotal)}` : `Sampling ${job.done.toLocaleString()} of ${job.total.toLocaleString()} files of equal size`}</span>
      ${job && html`<button class="btn sm" onClick=${() => app.cancelJob(job.id)}>Cancel</button>`}</div>`}
    ${!running && !res && html`<div class="empty rel"><${Icon} n="copy" size=${34} /><h3>Find files you have twice</h3><p>Compares contents, so only truly identical files count. Programs, games and app data are skipped, because their copies are there on purpose.</p></div>`}
    ${res && res.groups.length === 0 && html`<div class="empty rel"><${Icon} n="check" size=${34} /><h3>No duplicates found</h3><p>Nothing in this scope is stored twice.</p></div>`}
    ${res && res.groups.length > 0 && html`
      <div class="cl-sum"><span><b>${fmtBytes(res.wasted)}</b> could be freed from <b>${plural(res.totalGroups, 'group')}</b> of duplicates</span>
        <div><button class="btn sm" onClick=${() => suggest(res)}>Suggest</button><button class="btn sm" onClick=${() => setPick(new Set())}>Clear</button>
        <button class="btn sm danger" disabled=${!pick.size} onClick=${del}><${Icon} n="trash" size=${14} /> ${pick.size ? `Recycle ${pick.size} (${fmtBytes(freed)})` : 'Recycle'}</button></div></div>
      <div class="cl-groups">${res.groups.map((g) => html`<section class="grp-card" key=${g.hash}>
        <header><${FileIcon} ext=${baseName(g.files[0].path).split('.').pop()} size=${22} /><b>${plural(g.files.length, 'copy', 'copies')} · ${fmtBytes(g.size)} each</b><em>${fmtBytes(g.size * (g.files.length - 1))} wasted</em></header>
        ${g.files.map((f) => html`<label class=${cls('cl-file', pick.has(f.path) && 'on')} key=${f.path}><input type="checkbox" checked=${pick.has(f.path)} onChange=${() => toggle(g, f.path)} />
          <div><b dir="auto">${f.name}</b><span class="mono" title=${f.path}>${parentPath(f.path)}</span></div>${!pick.has(f.path) && html`<i class="keep">Stays</i>`}${f.project && html`<i class="tagp">In a code project</i>`}<em>${fmtDate(f.mtime)}</em>
          <button class="tb" title="Show in folder" aria-label="Show in folder" onClick=${(e) => { e.preventDefault(); app.go(parentPath(f.path), { select: f.path }); }}><${Icon} n="folder" size=${14} /></button></label>`)}</section>`)}</div>`}
  </div>`;
}

/* ------------------------------------ suggestions --------------------------------- */

/** Things programs rebuild by themselves. Ticked in advance, removed for good. */
function Safe({ data, reload }) {
  const cats = [...data.safe, ...(data.bin.count ? [{ id: 'bin', title: 'Recycle Bin', desc: `${plural(data.bin.count, 'item')} you already deleted. Emptying it is final.`, size: data.bin.size, items: [] }] : [])];
  // The bin is the user's safety net, so it is never ticked for them.
  const [off, setOff] = useState(() => new Set(['bin']));
  const on = { has: (id) => !off.has(id) && cats.some((c) => c.id === id) };
  const [open, setOpen] = useState(null);
  const [busy, setBusy] = useState(false);
  const total = cats.filter((c) => on.has(c.id)).reduce((n, c) => n + c.size, 0);
  const job = app.activeJobs.find((j) => j.kind === 'cleanup');
  const flip = (id) => setOff((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });
  const run = async () => {
    const names = cats.filter((c) => on.has(c.id)).map((c) => c.title.toLowerCase());
    const ok = await app.confirm({ title: `Free about ${fmtBytes(total)}?`, message: `This removes for good: ${names.join(', ')}. None of your own files are touched${on.has('bin') ? ', except what is already in the Recycle Bin' : ''}.`, confirm: 'Clean up', danger: on.has('bin') });
    if (!ok) return;
    setBusy(true);
    try {
      const { job: j, result } = await app.job('/api/cleanup/run', { ids: cats.filter((c) => on.has(c.id)).map((c) => c.id) }, { silent: true });
      app.toast(j.error || `Freed ${fmtBytes(result.freed || 0)}${result.freed < total * 0.9 ? '. Files in use were skipped.' : ''}`, { kind: j.error ? 'error' : 'ok' });
    } catch (e) { app.toast(e.message, { kind: 'error' }); }
    setBusy(false); reload();
  };
  if (!cats.length) return html`<div class="cl-done"><${Icon} n="check" size=${18} /> Caches and temporary files are already clean.</div>`;
  return html`<section class="cl-card">
    <header><${Icon} n="shield" size=${20} /><div><b>Safe to remove</b><span>Programs rebuild these by themselves when they need them.</span></div>
      <button class="btn primary" disabled=${busy || !total} onClick=${run}>${busy ? html`<span class="spin"></span> ${fmtBytes(job?.bytesDone || 0)}` : `Free ${fmtBytes(total)}`}</button></header>
    ${cats.map((c) => html`<div class="cl-cat" key=${c.id}><label><input type="checkbox" checked=${on.has(c.id)} onChange=${() => flip(c.id)} /><div><b>${c.title}</b><span>${c.desc}</span></div><em>${fmtBytes(c.size)}</em></label>
      ${c.items.length > 0 && html`<button class="tb" aria-expanded=${open === c.id} title="Show what is in it" onClick=${() => setOpen(open === c.id ? null : c.id)}><${Icon} n=${open === c.id ? 'chevU' : 'chevD'} size=${14} /></button>`}
      ${open === c.id && html`<ul>${c.items.slice(0, 40).map((i) => html`<li key=${i.path} title=${i.path}><span dir="auto">${i.note && !i.note.includes(i.name) ? `${i.note}: ${i.name}` : i.name}</span><em>${fmtBytes(i.size)}</em></li>`)}${c.items.length > 40 && html`<li>and ${c.items.length - 40} more</li>`}</ul>`}</div>`)}
  </section>`;
}

/** The user's own files: nothing is ticked, everything goes to the Recycle Bin. */
function Review({ cat, reload }) {
  const [open, setOpen] = useState(false);
  const [picked, setPick] = useState(new Set());
  const pick = new Set(cat.items.filter((i) => picked.has(i.path)).map((i) => i.path));
  const flip = (p) => setPick((s) => { const n = new Set(s); n.has(p) ? n.delete(p) : n.add(p); return n; });
  const size = cat.items.filter((i) => pick.has(i.path)).reduce((n, i) => n + i.size, 0);
  const all = pick.size === cat.items.length;
  const show = (e, i) => { e.preventDefault(); e.stopPropagation(); app.go(parentPath(i.path), { select: i.path, newTab: true }); };
  return html`<section class=${cls('cl-card rev', open && 'open')}>
    <header onClick=${() => setOpen(!open)}><${Icon} n=${open ? 'chevD' : 'chevR'} size=${15} /><div><b>${cat.title}</b><span>${cat.desc}</span></div>
      <em>${cat.size ? fmtBytes(cat.size) : ''}<small>${plural(cat.count, 'item')}</small></em></header>
    ${open && html`<div class="cl-act"><label class="chk"><input type="checkbox" checked=${all} onChange=${() => setPick(all ? new Set() : new Set(cat.items.map((i) => i.path)))} /> Select all</label>
      <button class="btn sm danger" disabled=${!pick.size} onClick=${async () => { const gone = await app.ops.remove([...pick]); if (gone?.length) { setPick(new Set()); app.forgetCleanup(gone); reload(); } }}><${Icon} n="trash" size=${14} /> ${pick.size ? `Recycle ${pick.size}${size ? ` (${fmtBytes(size)})` : ''}` : 'Recycle'}</button></div>
      <div class="cl-files">${cat.items.map((i) => { const e = { ...i, ext: i.isDir ? '' : extOf(i.path) }; return html`<label class=${cls('cl-file', pick.has(i.path) && 'on')} key=${i.path}><input type="checkbox" checked=${pick.has(i.path)} onChange=${() => flip(i.path)} />
        <${EntryIcon} e=${e} size=${20} /><div><b dir="auto">${i.name}</b><span title=${i.path} dir="auto">${parentPath(i.path)}</span></div><i class="why">${i.note}</i><em>${i.size ? fmtBytes(i.size) : ''}</em>
        ${!i.isDir && html`<button class="tb" title="Preview" aria-label="Preview" onClick=${(ev) => { ev.preventDefault(); app.openQuickLook(app.pane, e); }}><${Icon} n="eye" size=${14} /></button>`}
        <button class="tb" title="Show in folder" aria-label="Show in folder" onClick=${(ev) => show(ev, i)}><${Icon} n="folder" size=${14} /></button></label>`; })}</div>`}
  </section>`;
}

function Suggestions() {
  const { data, error } = app.cleanup;
  const load = () => app.loadCleanup({ force: true });
  if (!data) {
    return error ? html`<div class="empty rel"><${Icon} n="alert" size=${32} /><h3>The suggestions could not be loaded</h3><p>${error}</p><div class="empty-actions"><button class="btn" onClick=${load}>Try again</button></div></div>`
      : html`<div class="empty rel"><${Icon} n="sparkles" size=${32} /><h3>Preparing your first suggestions</h3><p>This happens once and takes a few seconds. After that they are ready whenever you come here.</p></div>`;
  }
  return html`<div class="cl-tab"><${Safe} data=${data} reload=${load} />
    ${!data.ready && html`<p class="hint">This PC is still being learned. More suggestions appear below when that is done.</p>`}
    ${data.review.length > 0 && html`<h2 class="cl-h">Worth a look</h2><p class="hint">Your own files, so you decide. What you pick goes to the ${app.ops.trashName}.</p>${data.review.map((c) => html`<${Review} key=${c.id} cat=${c} reload=${load} />`)}`}</div>`;
}

export function CleanupView({ pane }) {
  useEmit(app);
  const [tab, pickTab] = useState(app.cleanupTab || 'tips');
  const setTab = (t) => { app.cleanupTab = t; pickTab(t); };
  const c = app.cleanup;
  useEffect(() => { app.loadCleanup(); }, []);
  const tabs = [['tips', 'Suggestions', 'sparkles'], ['dups', 'Duplicates', 'copy']];
  return html`<div class="cl">
    <header class="page-h"><h1>Cleanup</h1></header>
    <div class="cl-tabs" role="tablist">${tabs.map(([k, l, ic]) => html`<button role="tab" aria-selected=${tab === k} class=${cls(tab === k && 'on')} onClick=${() => setTab(k)}><${Icon} n=${ic} size=${15} />${l}</button>`)}
      ${tab === 'tips' && c.data && html`<span class="cl-when">${c.busy ? 'Checking again' : `Checked ${relTime(c.at / 1000)}`}<button class="tb" disabled=${!!c.busy} title="Check again" aria-label="Check again" onClick=${() => app.loadCleanup({ force: true })}>${c.busy ? html`<span class="spin sm"></span>` : html`<${Icon} n="refresh" size=${14} />`}</button></span>`}</div>
    <div class="cl-body">${tab === 'tips' ? html`<${Suggestions} />` : html`<${Duplicates} pane=${pane} />`}</div>
  </div>`;
}
