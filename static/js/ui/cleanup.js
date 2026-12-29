import { html, useEffect, useMemo, useState } from '/vendor/preact.js';
import { app } from '../state/app.js';
import { useEmit } from '../lib/store.js';
import { get, post } from '../lib/api.js';
import { Icon, EntryIcon, FileIcon, FolderIcon } from '../lib/icons.js';
import { baseName, cls, fmtBytes, fmtDate, parentPath, plural } from '../lib/util.js';

const SIZES = [[0, 'Any size'], [102400, 'Over 100 KB'], [1048576, 'Over 1 MB'], [10485760, 'Over 10 MB'], [104857600, 'Over 100 MB']];

function NeedsIndex({ pane }) {
  return html`<div class="empty"><${Icon} n="database" size=${36} /><h3>Cleanup needs the search index</h3><p>It finds duplicates, big files and empty folders from the index, which is why it can scan millions of files in seconds.</p>
    <div class="empty-actions"><button class="btn primary" onClick=${() => app.startIndex([pane.cwd || app.home])}><${Icon} n="database" /> Index ${pane.cwd ? 'current folder' : 'home folder'}</button></div></div>`;
}

function Duplicates({ pane }) {
  const [scope, setScope] = useState(pane.cwd && app.isIndexed(pane.cwd) ? pane.cwd : '');
  const [min, setMin] = useState(1048576);
  const [res, setRes] = useState(null);
  const [running, setRunning] = useState(false);
  const [pick, setPick] = useState(new Set());
  const job = app.activeJobs.find((j) => j.kind === 'duplicates');

  const scan = async () => {
    setRunning(true); setRes(null); setPick(new Set());
    try {
      const { job: j, result } = await app.job('/api/analyze/duplicates', { scope: scope || undefined, minSize: min }, { silent: true });
      if (j.state === 'error') app.toast(j.error, { kind: 'error' }); else setRes(result);
    } catch (e) { app.toast(e.message, { kind: 'error' }); }
    setRunning(false);
  };
  const keep = (rule) => {
    const s = new Set();
    for (const g of res.groups) {
      const sorted = [...g.files].sort((a, b) => (rule === 'newest' ? b.mtime - a.mtime : a.mtime - b.mtime));
      sorted.slice(1).forEach((f) => s.add(f.path));
    }
    setPick(s);
  };
  const toggle = (p) => setPick((s) => { const n = new Set(s); n.has(p) ? n.delete(p) : n.add(p); return n; });
  const freed = res ? res.groups.reduce((n, g) => n + g.files.filter((f) => pick.has(f.path)).length * g.size, 0) : 0;
  const del = async () => {
    const paths = [...pick];
    await app.ops.remove(paths);
    const gone = new Set(paths);
    setRes((r) => ({ ...r, groups: r.groups.map((g) => ({ ...g, files: g.files.filter((f) => !app.pane.map.has(f.path) || true).filter((f) => !gone.has(f.path)) })).filter((g) => g.files.length > 1) }));
    setPick(new Set());
  };
  const pct = job && job.total ? Math.round((job.done / job.total) * 100) : 0;

  return html`<div class="cl-tab">
    <div class="cl-bar">
      <label>Look in <select class="fld pick" value=${scope} onChange=${(e) => setScope(e.currentTarget.value)}><option value="">Everything indexed</option>${app.roots.map((r) => html`<option value=${r.path}>${r.path}</option>`)}${pane.cwd && app.isIndexed(pane.cwd) && !app.roots.some((r) => r.path === pane.cwd) ? html`<option value=${pane.cwd}>${pane.cwd}</option>` : null}</select></label>
      <label>Files <select class="fld pick" value=${min} onChange=${(e) => setMin(+e.currentTarget.value)}>${SIZES.map(([v, l]) => html`<option value=${v}>${l}</option>`)}</select></label>
      <button class="btn primary" disabled=${running} onClick=${scan}><${Icon} n="sparkles" /> ${running ? 'Scanning…' : res ? 'Scan again' : 'Find duplicates'}</button>
    </div>
    ${running && html`<div class="cl-prog"><div class="bar"><i style=${{ width: `${pct}%` }} class=${pct ? '' : 'ind'}></i></div><span>${job ? `Comparing ${job.done.toLocaleString()} of ${job.total.toLocaleString()} candidates${job.current ? ` — ${job.current}` : ''}` : 'Starting…'}</span>
      ${job && html`<button class="btn sm" onClick=${() => app.cancelJob(job.id)}>Cancel</button>`}</div>`}
    ${!running && !res && html`<div class="empty rel"><${Icon} n="copy" size=${34} /><h3>Find files you have twice</h3><p>Files are grouped by size, then confirmed byte-for-byte with SHA-256, so “duplicates” really are identical.</p></div>`}
    ${res && res.groups.length === 0 && html`<div class="empty rel"><${Icon} n="check" size=${34} /><h3>No duplicates found</h3><p>Nothing in this scope is stored twice.</p></div>`}
    ${res && res.groups.length > 0 && html`
      <div class="cl-sum"><span><b>${fmtBytes(res.wasted)}</b> could be freed from <b>${plural(res.totalGroups, 'group')}</b> of duplicates</span>
        <div><button class="btn sm" onClick=${() => keep('newest')}>Keep newest</button><button class="btn sm" onClick=${() => keep('oldest')}>Keep oldest</button><button class="btn sm" onClick=${() => setPick(new Set())}>Clear</button>
        <button class="btn sm danger" disabled=${!pick.size} onClick=${del}><${Icon} n="trash" size=${14} /> Delete ${pick.size || ''}${pick.size ? ` (${fmtBytes(freed)})` : ''}</button></div></div>
      <div class="cl-groups">${res.groups.map((g) => html`<section class="grp-card" key=${g.hash}>
        <header><${FileIcon} ext=${baseName(g.files[0].path).split('.').pop()} size=${22} /><b>${plural(g.files.length, 'copy', 'copies')} · ${fmtBytes(g.size)} each</b><em>${fmtBytes(g.size * (g.files.length - 1))} wasted</em></header>
        ${g.files.map((f) => html`<label class=${cls('cl-file', pick.has(f.path) && 'on')} key=${f.path}><input type="checkbox" checked=${pick.has(f.path)} onChange=${() => toggle(f.path)} />
          <div><b dir="auto">${f.name}</b><span class="mono" title=${f.path}>${parentPath(f.path)}</span></div><em>${fmtDate(f.mtime)}</em>
          <button class="tb" title="Show in folder" aria-label="Show in folder" onClick=${(e) => { e.preventDefault(); app.go(parentPath(f.path), { select: f.path }); }}><${Icon} n="folder" size=${14} /></button></label>`)}</section>`)}</div>`}
  </div>`;
}

function Large({ pane }) {
  const [list, setList] = useState(null);
  const [pick, setPick] = useState(new Set());
  const load = () => get('/api/search', { kind: 'file', sort: 'size', dir: 'desc', limit: 150 }).then((r) => setList(r.entries));
  useEffect(() => { load(); }, [app.roots.length]);
  if (!list) return html`<div class="empty rel"><span class="spin"></span></div>`;
  const toggle = (p) => setPick((s) => { const n = new Set(s); n.has(p) ? n.delete(p) : n.add(p); return n; });
  const total = list.filter((e) => pick.has(e.path)).reduce((n, e) => n + e.size, 0);
  const max = list[0]?.size || 1;
  return html`<div class="cl-tab"><div class="cl-sum"><span>The ${list.length} biggest files in the index</span>
    <div><button class="btn sm danger" disabled=${!pick.size} onClick=${async () => { await app.ops.remove([...pick]); setPick(new Set()); load(); }}><${Icon} n="trash" size=${14} /> Delete ${pick.size || ''}${pick.size ? ` (${fmtBytes(total)})` : ''}</button></div></div>
    <div class="cl-files">${list.map((e) => html`<label class=${cls('cl-file big', pick.has(e.path) && 'on')} key=${e.path}><input type="checkbox" checked=${pick.has(e.path)} onChange=${() => toggle(e.path)} />
      <${EntryIcon} e=${e} size=${20} /><div><b dir="auto">${e.name}</b><span class="mono" title=${e.path}>${parentPath(e.path)}</span><div class="bar"><i style=${{ width: `${(e.size / max) * 100}%` }}></i></div></div>
      <em>${fmtBytes(e.size)}</em><button class="tb" title="Show in folder" aria-label="Show in folder" onClick=${(ev) => { ev.preventDefault(); app.go(parentPath(e.path), { select: e.path }); }}><${Icon} n="folder" size=${14} /></button></label>`)}</div></div>`;
}

function Empty({ pane }) {
  const [list, setList] = useState(null);
  const [pick, setPick] = useState(new Set());
  const load = () => get('/api/analyze/empty-dirs').then((r) => setList(r.folders));
  useEffect(() => { load(); }, [app.roots.length]);
  if (!list) return html`<div class="empty rel"><span class="spin"></span></div>`;
  const toggle = (p) => setPick((s) => { const n = new Set(s); n.has(p) ? n.delete(p) : n.add(p); return n; });
  if (!list.length) return html`<div class="empty rel"><${Icon} n="check" size=${34} /><h3>No empty folders</h3></div>`;
  return html`<div class="cl-tab"><div class="cl-sum"><span><b>${plural(list.length, 'empty folder')}</b> in the index</span>
    <div><button class="btn sm" onClick=${() => setPick(new Set(list.map((f) => f.path)))}>Select all</button><button class="btn sm" onClick=${() => setPick(new Set())}>Clear</button>
      <button class="btn sm danger" disabled=${!pick.size} onClick=${async () => { await app.ops.remove([...pick]); setPick(new Set()); load(); }}><${Icon} n="trash" size=${14} /> Delete ${pick.size || ''}</button></div></div>
    <div class="cl-files">${list.map((f) => html`<label class=${cls('cl-file', pick.has(f.path) && 'on')} key=${f.path}><input type="checkbox" checked=${pick.has(f.path)} onChange=${() => toggle(f.path)} />
      <${FolderIcon} size=${20} /><div><b dir="auto">${f.name}</b><span class="mono" title=${f.path}>${parentPath(f.path)}</span></div><em>${fmtDate(f.mtime)}</em>
      <button class="tb" title="Open folder" aria-label="Open folder" onClick=${(ev) => { ev.preventDefault(); app.go(f.path); }}><${Icon} n="external" size=${14} /></button></label>`)}</div></div>`;
}

export function CleanupView({ pane }) {
  useEmit(app);
  const [tab, setTab] = useState('dups');
  const tabs = [['dups', 'Duplicates', 'copy'], ['large', 'Largest files', 'pie'], ['empty', 'Empty folders', 'folder']];
  return html`<div class="cl">
    <header class="page-h"><h1>Cleanup</h1><p>Reclaim space safely. Everything you delete goes to the ${app.ops.trashName} and can be undone with Ctrl+Z.</p></header>
    <div class="cl-tabs" role="tablist">${tabs.map(([k, l, ic]) => html`<button role="tab" aria-selected=${tab === k} class=${cls(tab === k && 'on')} onClick=${() => setTab(k)}><${Icon} n=${ic} size=${15} />${l}</button>`)}</div>
    <div class="cl-body">${!app.roots.length ? html`<${NeedsIndex} pane=${pane} />` : tab === 'dups' ? html`<${Duplicates} pane=${pane} />` : tab === 'large' ? html`<${Large} pane=${pane} />` : html`<${Empty} pane=${pane} />`}</div>
  </div>`;
}
