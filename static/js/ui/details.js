import { html, useEffect, useMemo, useState } from '/vendor/preact.js';
import { app } from '../state/app.js';
import { useEmit } from '../lib/store.js';
import { get, rawUrl } from '../lib/api.js';
import { Icon, EntryIcon, FolderIcon, LABELS, labelName, kindOf, typeName, KIND_LABEL, KIND_ORDER, previewKind } from '../lib/icons.js';
import { baseName, cls, fmtBytes, fmtDate, fmtDuration, parentPath, plural, relTime } from '../lib/util.js';
import { runCommand } from '../state/commands.js';
import { Preview } from './preview.js';

const Row = ({ k, children }) => html`<div class="dt-row"><dt>${k}</dt><dd>${children}</dd></div>`;

function LabelPicker({ entries }) {
  const paths = entries.map((e) => e.path);
  const cur = entries.every((e) => e.label === entries[0].label) ? entries[0].label : undefined;
  const starred = entries.every((e) => e.star);
  return html`<div class="dt-tags">
    <button class=${cls('tb star', starred && 'on')} title=${starred ? 'Remove star' : 'Add star'} aria-label="Star" aria-pressed=${starred} onClick=${() => app.ops.toggleStar(entries)}><${Icon} n="star" size=${15} fill=${starred} /></button>
    <span class="vsep"></span>
    ${LABELS.map((c) => html`<button key=${c} class=${cls('lbl-btn', cur === c && 'on')} title=${labelName(c)} aria-label=${labelName(c)} aria-pressed=${cur === c} style=${{ '--c': `var(--lbl-${c})` }}
      onClick=${() => app.ops.setLabel(paths, cur === c ? '' : c)}><i></i></button>`)}
  </div>`;
}

function Breakdown({ items }) {
  const rows = useMemo(() => {
    const m = new Map();
    for (const e of items) {
      const k = kindOf(e);
      const r = m.get(k) || { k, n: 0, size: 0 };
      r.n++; r.size += e.isDir ? 0 : e.size; m.set(k, r);
    }
    return [...m.values()].sort((a, b) => (b.size - a.size) || (b.n - a.n));
  }, [items]);
  const total = rows.reduce((n, r) => n + (r.size || r.n * 1), 0) || 1;
  const byCount = rows.every((r) => !r.size);
  if (!rows.length) return null;
  return html`<div class="bk">
    <div class="bk-bar">${rows.map((r) => html`<i key=${r.k} title=${`${r.k === 'folder' ? 'Folders' : KIND_LABEL[r.k]}: ${r.n}`} style=${{ flex: byCount ? r.n : Math.max(r.size, total * 0.01), background: `var(--c-${r.k === 'folder' ? 'other' : r.k})` }}></i>`)}</div>
    <ul>${rows.slice(0, 6).map((r) => html`<li key=${r.k}><i style=${{ background: `var(--c-${r.k === 'folder' ? 'other' : r.k})` }}></i><span>${r.k === 'folder' ? 'Folders' : KIND_LABEL[r.k]}</span><em>${r.n}${r.size ? ` · ${fmtBytes(r.size)}` : ''}</em></li>`)}</ul>
  </div>`;
}

function OneDetail({ e, pane }) {
  const [meta, setMeta] = useState({});
  const [dims, setDims] = useState(null);
  const kind = previewKind(e);
  useEffect(() => {
    setMeta({}); setDims(null);
    if (kind === 'image' && !e.isDir && e.ext !== 'svg' && e.size < 25 * 1024 * 1024) {
      const im = new Image();
      im.onload = () => setDims({ w: im.naturalWidth, h: im.naturalHeight });
      im.src = rawUrl(e.path);
      return () => { im.onload = null; };
    }
  }, [e.path, e.mtime]);
  const m = { ...meta, ...(dims || {}) };
  const loc = parentPath(e.path);
  return html`<div class="dt-scroll">
    <div class=${cls('dt-pv', e.isDir && 'dir')}><${Preview} e=${e} key=${e.path + e.mtime} onMeta=${(x) => setMeta((p) => ({ ...p, ...x }))} /></div>
    <div class="dt-name"><b dir="auto">${e.name}</b><span>${typeName(e)}</span></div>
    <${LabelPicker} entries=${[e]} />
    <div class="dt-actions">
      <button class="btn sm" onClick=${() => app.ops.open(e)}><${Icon} n="external" size=${14} />Open</button>
      ${!e.isDir && html`<a class="btn sm" href=${rawUrl(e.path, true)} download><${Icon} n="download" size=${14} />Download</a>`}
      <button class="btn sm" onClick=${() => runCommand('properties')}><${Icon} n="info" size=${14} />Properties</button>
    </div>
    <dl class="dt">
      ${!e.isDir && html`<${Row} k="Size">${fmtBytes(e.size)}<small> (${e.size.toLocaleString()} bytes)</small><//>`}
      ${m.w && html`<${Row} k="Dimensions">${m.w} × ${m.h} px<//>`}
      ${m.duration && isFinite(m.duration) && html`<${Row} k="Duration">${fmtDuration(m.duration)}<//>`}
      ${m.lines && html`<${Row} k="Lines">${m.lines.toLocaleString()} · ${m.encoding}<//>`}
      <${Row} k="Modified">${fmtDate(e.mtime)}<small> ${relTime(e.mtime)}</small><//>
      ${e.ctime ? html`<${Row} k="Created">${fmtDate(e.ctime)}<//>` : null}
      ${loc && pane.view !== 'browse' && html`<${Row} k="Location"><button class="link mono small" title=${loc} onClick=${() => app.go(loc, { select: e.path })}>${loc}</button><//>`}
      ${(e.readonly || e.hidden || e.link) && html`<${Row} k="Attributes">${[e.readonly && 'Read-only', e.hidden && 'Hidden', e.link && 'Link'].filter(Boolean).join(', ')}<//>`}
    </dl>
  </div>`;
}

function ManyDetail({ entries, pane }) {
  const files = entries.filter((e) => !e.isDir);
  const size = files.reduce((n, e) => n + e.size, 0);
  return html`<div class="dt-scroll">
    <div class="dt-stack">${entries.slice(0, 3).reverse().map((e, i) => html`<span key=${e.path} style=${{ transform: `translate(${(i - 1) * 16}px, ${(i - 1) * 4}px) rotate(${(i - 1) * 5}deg)` }}><${EntryIcon} e=${e} size=${72} /></span>`)}</div>
    <div class="dt-name center"><b>${plural(entries.length, 'item')} selected</b>
      <span>${files.length ? `${plural(files.length, 'file')}, ${fmtBytes(size)}` : ''}${files.length && entries.length > files.length ? '  ·  ' : ''}${entries.length > files.length ? plural(entries.length - files.length, 'folder') : ''}</span></div>
    <${LabelPicker} entries=${entries} />
    <div class="dt-actions wrap">
      <button class="btn sm" onClick=${() => runCommand('copy')}><${Icon} n="copy" size=${14} />Copy</button>
      <button class="btn sm" onClick=${() => runCommand('cut')}><${Icon} n="cut" size=${14} />Cut</button>
      <button class="btn sm" onClick=${() => runCommand('zip')}><${Icon} n="archive" size=${14} />Compress</button>
      <button class="btn sm" onClick=${() => runCommand('bulkRename')}><${Icon} n="wand" size=${14} />Rename</button>
      <button class="btn sm danger-o" onClick=${() => runCommand('delete')}><${Icon} n="trash" size=${14} />Delete</button>
    </div>
    <h5>Contents</h5><${Breakdown} items=${entries} />
  </div>`;
}

function FolderSummary({ pane }) {
  const [sz, setSz] = useState(null);
  const [busy, setBusy] = useState(false);
  const d = pane.data;
  useEffect(() => { setSz(null); if (pane.view === 'browse' && app.isIndexed(pane.path)) measure(); }, [pane.path]);
  async function measure() {
    setBusy(true);
    try { setSz(await get('/api/analyze/size', { path: pane.path })); } catch (_) { /* ignore */ }
    setBusy(false);
  }
  if (pane.view !== 'browse' || !d) {
    return html`<div class="dt-empty"><${Icon} n="panelR" size=${26} /><p>${pane.view === 'home' ? 'Pick a drive or folder to start.' : 'Select a file to see its details here.'}</p></div>`;
  }
  const drive = app.drives.filter((x) => pane.path.toLowerCase().startsWith(x.mount.toLowerCase())).sort((a, b) => b.mount.length - a.mount.length)[0];
  const pct = drive ? Math.round(((drive.total - drive.free) / drive.total) * 100) : 0;
  return html`<div class="dt-scroll">
    <div class="dt-folder"><${FolderIcon} size=${72} name=${baseName(pane.path)} />
      <b dir="auto">${baseName(pane.path) || pane.path}</b><span class="mono small ell" title=${pane.path}>${pane.path}</span></div>
    <dl class="dt">
      <${Row} k="Contains">${plural(d.folders, 'folder')}, ${plural(d.files, 'file')}<//>
      <${Row} k="Files total">${fmtBytes(d.totalSize)}<//>
      <${Row} k="With subfolders">${sz ? html`${fmtBytes(sz.size)}<small> ${plural(sz.files, 'file')}${sz.partial ? ', so far' : ''}</small>` : busy ? html`<span class="spin sm"></span> Measuring…` : html`<button class="link" onClick=${measure}>Calculate</button>`}<//>
      ${drive && html`<${Row} k="Drive"><div class=${cls('bar', pct > 90 && 'full')}><i style=${{ width: `${pct}%` }}></i></div><small>${fmtBytes(drive.free)} free of ${fmtBytes(drive.total)}</small><//>`}
      <${Row} k="Indexed">${app.isIndexed(pane.path) ? 'Yes — searchable instantly' : html`No <button class="link" onClick=${() => app.startIndex([pane.path])}>Index this folder</button>`}<//>
    </dl>
    <h5>By type</h5><${Breakdown} items=${pane.items} />
    <div class="dt-actions wrap">
      <button class="btn sm" onClick=${() => runCommand('pin')}><${Icon} n="pin" size=${14} />${app.isPinned(pane.path) ? 'Unpin' : 'Pin'}</button>
      <button class="btn sm" onClick=${() => pane.showView('usage', true, pane.path)}><${Icon} n="pie" size=${14} />Storage</button>
      <button class="btn sm" onClick=${() => runCommand('terminal')}><${Icon} n="terminal" size=${14} />Terminal</button>
    </div>
  </div>`;
}

export function Details() {
  useEmit(app, app.pane);
  const pane = app.pane;
  const sel = pane.selectedEntries();
  return html`<aside class="details" aria-label="Details">
    ${sel.length === 0 ? html`<${FolderSummary} pane=${pane} />`
      : sel.length === 1 ? html`<${OneDetail} e=${sel[0]} pane=${pane} key=${sel[0].path} />`
      : html`<${ManyDetail} entries=${sel} pane=${pane} />`}
  </aside>`;
}
