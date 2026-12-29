import { html, useEffect, useMemo, useRef, useState } from '/vendor/preact.js';
import { app } from '../state/app.js';
import { useEmit } from '../lib/store.js';
import { get } from '../lib/api.js';
import { Icon, EntryIcon, FolderIcon, GROUPS } from '../lib/icons.js';
import { cls, fmtBytes, parentPath, pathSegments, plural, samePath } from '../lib/util.js';
import { KindBar, KindTable, gColor } from './charts.js';
import { FileRows } from './home.js';

/** Squarified treemap (Bruls, Huizing, van Wijk). Items must be sorted by value, descending. */
function squarify(items, W, H) {
  const total = items.reduce((n, i) => n + i.value, 0);
  if (!total || W < 2 || H < 2) return [];
  const scale = (W * H) / total;
  const rects = [];
  let x = 0, y = 0, w = W, h = H, row = [], rowArea = 0;
  const worst = (areas, side) => {
    const s = areas.reduce((a, b) => a + b, 0);
    return Math.max((side * side * Math.max(...areas)) / (s * s), (s * s) / (side * side * Math.min(...areas)));
  };
  const flush = () => {
    if (w >= h) {
      const rw = rowArea / h; let cy = y;
      row.forEach((r) => { const ih = r.area / rw; rects.push({ ...r.item, x, y: cy, w: rw, h: ih }); cy += ih; });
      x += rw; w -= rw;
    } else {
      const rh = rowArea / w; let cx = x;
      row.forEach((r) => { const iw = r.area / rh; rects.push({ ...r.item, x: cx, y, w: iw, h: rh }); cx += iw; });
      y += rh; h -= rh;
    }
    row = []; rowArea = 0;
  };
  for (const item of items) {
    const area = item.value * scale;
    const side = Math.min(w, h);
    if (row.length && worst([...row.map((r) => r.area), area], side) > worst(row.map((r) => r.area), side)) flush();
    row.push({ item, area }); rowArea += area;
  }
  if (row.length) flush();
  return rects;
}

const label = (g) => GROUPS.find((x) => x.g === g)?.label || 'Other files';

/** Two levels of folders: each big tile shows what is inside it. */
function Treemap({ data, onDrill, onMenu, hot, setHot }) {
  const wrap = useRef(null);
  const [box, setBox] = useState({ w: 0, h: 0 });
  const [tip, setTip] = useState(null);
  useEffect(() => {
    const el = wrap.current; if (!el) return;
    const ro = new ResizeObserver(() => setBox({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const rects = useMemo(() => {
    const items = data.items.filter((i) => i.size > 0);
    const top = items.slice(0, 70).map((i) => ({ ...i, value: i.size }));
    const rest = items.slice(70).reduce((n, i) => n + i.size, 0) + (data.restSize || 0);
    if (rest > 0) top.push({ name: 'Everything smaller', rest: true, size: rest, value: rest, group: 'other' });
    return squarify(top, box.w, box.h).map((r) => {
      // Room for the folder's own name, then its contents below.
      if (!r.children?.length || r.w < 110 || r.h < 84) return r;
      const shown = r.children.reduce((n, c) => n + c.size, 0);
      const kids = r.children.map((c) => ({ ...c, value: c.size }));
      if (r.size - shown > r.size * 0.01) kids.push({ name: 'Smaller items', rest: true, size: r.size - shown, value: r.size - shown, group: r.group });
      return { ...r, kids: squarify(kids.sort((a, b) => b.value - a.value), r.w - 10, r.h - 33) };
    });
  }, [data, box.w, box.h]);
  const over = (e, r) => { e.stopPropagation(); const b = wrap.current.getBoundingClientRect(); setTip({ r, x: Math.min(e.clientX - b.left + 14, box.w - 250), y: Math.min(e.clientY - b.top + 16, box.h - 84) }); setHot(r.path || null); };
  const tile = (r, inner) => html`<div key=${r.path || r.name} class=${cls('tm-c', r.kids && 'has', inner && 'in', hot && hot === r.path && 'hot')} style=${{ left: `${r.x}px`, top: `${r.y}px`, width: `${r.w}px`, height: `${r.h}px`, '--g': gColor(r.group) }}
    onMouseMove=${(e) => over(e, r)} onClick=${(e) => { e.stopPropagation(); if (r.path) onDrill(r); }} onContextMenu=${(e) => { e.preventDefault(); e.stopPropagation(); if (r.path) onMenu(e, r); }}>
    <div class="tm-in">${r.w > 56 && r.h > 26 && html`<b dir="auto">${r.name}</b>${(r.kids || r.h > 42) && html`<span>${fmtBytes(r.size)}</span>`}`}
      ${r.kids && html`<div class="tm-kids">${r.kids.filter((k) => k.w > 5 && k.h > 5).map((k) => tile(k, true))}</div>`}</div></div>`;
  const fits = (r) => r.w > 5 && r.h > 5;
  return html`<div class="tm" ref=${wrap} onMouseLeave=${() => { setTip(null); setHot(null); }}>${rects.filter(fits).map((r) => tile(r))}
    ${tip && html`<div class="tm-tip" style=${{ left: `${Math.max(4, tip.x)}px`, top: `${Math.max(4, tip.y)}px` }}><b dir="auto">${tip.r.name}</b><span>${fmtBytes(tip.r.size)}, ${((tip.r.size / (data.total || 1)) * 100).toFixed(1)}% of this folder</span>
      <span><i style=${{ background: gColor(tip.r.group) }}></i>${tip.r.isDir ? `Mostly ${label(tip.r.group).toLowerCase()}, ${plural(tip.r.files, 'file')}` : label(tip.r.group)}</span></div>`}</div>`;
}

export function UsageView({ pane }) {
  useEmit(pane, app);
  const path = pane.usagePath || pane.cwd || app.drives[0]?.mount || app.home;
  const [data, setData] = useState(null);
  const [err, setErr] = useState(null);
  const [hot, setHot] = useState(null);
  const [tab, setTab] = useState('folders');
  const [rev, setRev] = useState(0);

  useEffect(() => {
    let dead = false;
    setErr(null);
    get('/api/analyze/usage', { path }).then((d) => { if (!dead) setData(d); }).catch((e) => { if (!dead) { setData(null); setErr(e.message); } });
    return () => { dead = true; };
  }, [path, rev]);

  const drill = (it) => (it.isDir ? pane.showView('usage', true, it.path) : app.ops.open({ ...it, isDir: false }));
  const remove = async (it) => { await app.ops.remove([it.path]); setRev((n) => n + 1); };
  const menu = (ev, it) => {
    ev.preventDefault();
    app.showMenu(ev.clientX, ev.clientY, [
      it.isDir ? { label: 'Look inside', icon: 'pie', onClick: () => drill(it) } : { label: 'Open', icon: 'external', onClick: () => drill(it) },
      { label: it.isDir ? 'Open folder' : 'Show in folder', icon: 'folder', onClick: () => (it.isDir ? app.go(it.path) : app.go(parentPath(it.path), { select: it.path })) },
      { label: 'Copy path', icon: 'link', onClick: () => app.ops.copyPath([it]) },
      { type: 'sep' },
      { label: `Move to ${app.ops.trashName}`, icon: 'trash', danger: true, onClick: () => remove(it) },
    ]);
  };
  const segs = pathSegments(path);
  const fresh = data && samePath(data.path, path);
  const max = data?.items[0]?.size || 1;
  const oldest = data ? Math.max(1, ...data.ages.map((a) => a.size)) : 1;
  return html`<div class="us">
    <header class="us-head">
      <div class="us-crumbs">${app.drives.length > 1 && html`<div class="seg-ctl">${app.drives.map((d) => html`<button key=${d.mount} class=${cls(path.toLowerCase().startsWith(d.mount.toLowerCase()) && 'on')} onClick=${() => pane.showView('usage', true, d.mount)}>${d.mount.slice(0, 2)}</button>`)}</div>`}
        ${segs.map((s, i) => (i === 0 && app.drives.length > 1 ? null : html`<span key=${s.path}>${i > 0 && html`<${Icon} n="chevR" size=${12} class="sep" />`}<button class=${cls('crumb', i === segs.length - 1 && 'last')} onClick=${() => pane.showView('usage', true, s.path)}>${s.label}</button></span>`))}</div>
      <div class="us-sum">${!fresh && !err ? html`<span class="spin"></span>` : null}${data && html`<b>${fmtBytes(data.total)}</b><span>${plural(data.files, 'file')}</span>`}
        <button class="btn sm" onClick=${() => app.go(path)}><${Icon} n="folder" size=${14} /> Open folder</button></div>
    </header>
    ${data?.partial && html`<div class="us-warn"><${Icon} n="clock" size=${14} /> ${data.source === 'index' ? 'This PC is still being learned, so sizes are not complete yet.' : 'This folder is too large to measure completely right now. Sizes are what was found in ten seconds.'}</div>`}
    ${err ? html`<div class="empty rel"><${Icon} n="alert" size=${32} /><h3>This folder can’t be measured</h3><p>${err}</p></div>` : !data ? html`<div class="empty rel"><span class="spin"></span><p>Measuring ${path}</p></div>` : html`<div class=${cls('us-body', !fresh && 'stale')}>
      <div class="us-main">
        ${data.total > 0 ? html`<${Treemap} data=${data} onDrill=${drill} onMenu=${menu} hot=${hot} setHot=${setHot} />` : html`<div class="tm"><div class="empty"><h3>This folder is empty</h3></div></div>`}
        <div class="us-kinds"><${KindBar} kinds=${data.kinds} /><${KindTable} kinds=${data.kinds} onPick=${(p) => pane.openSearch({ kind: p.g === 'app' ? 'exe' : p.g, base: path, scope: 'here', sort: 'size', sortKey: 'size', sortDir: -1, run: true })} /></div>
      </div>
      <aside class="us-list">
        <div class="seg-ctl wide">${[['folders', 'Contents'], ['files', 'Biggest files'], ['age', 'By age']].map(([k, l]) => html`<button class=${cls(tab === k && 'on')} onClick=${() => setTab(k)}>${l}</button>`)}</div>
        ${tab === 'folders' && data.items.slice(0, 200).map((it) => html`<div key=${it.path} class=${cls('us-row', hot === it.path && 'hot')} title=${it.path} onMouseEnter=${() => setHot(it.path)} onMouseLeave=${() => setHot(null)}
          onClick=${() => drill(it)} onContextMenu=${(ev) => menu(ev, it)}>
          ${it.isDir ? html`<${FolderIcon} size=${18} name=${it.name} />` : html`<${EntryIcon} e=${it} size=${18} />`}
          <div><span class="nm" dir="auto">${it.name}</span><div class="bar"><i style=${{ width: `${(it.size / max) * 100}%`, background: gColor(it.group) }}></i></div></div>
          <em>${fmtBytes(it.size)}<small>${((it.size / (data.total || 1)) * 100).toFixed(0)}%</small></em></div>`)}
        ${tab === 'files' && html`<${FileRows} items=${data.top} value=${(e) => fmtBytes(e.size)} />`}
        ${tab === 'age' && html`<div class="ages"><p class="hint">When files were last changed. Old, large and forgotten is a good place to start.</p>${data.ages.map((a) => html`<div class="age" key=${a.label}><span>${a.label}</span><em>${fmtBytes(a.size)}</em><div class="bar"><i style=${{ width: `${(a.size / oldest) * 100}%` }}></i></div><small>${plural(a.count, 'file')}</small></div>`)}</div>`}
      </aside>
    </div>`}
  </div>`;
}
