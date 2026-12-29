import { html, useEffect, useMemo, useRef, useState } from '/vendor/preact.js';
import { app } from '../state/app.js';
import { useEmit } from '../lib/store.js';
import { get } from '../lib/api.js';
import { Icon, EntryIcon, FolderIcon, kindOfExt, KIND_LABEL } from '../lib/icons.js';
import { cls, fmtBytes, hueFor, parentPath, pathSegments, plural } from '../lib/util.js';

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

export function UsageView({ pane }) {
  useEmit(pane, app);
  const path = pane.usagePath || pane.cwd || app.home;
  const [data, setData] = useState(null);
  const [err, setErr] = useState(null);
  const [loading, setLoading] = useState(false);
  const [hot, setHot] = useState(null);
  const [box, setBox] = useState({ w: 600, h: 400 });
  const wrap = useRef(null);

  useEffect(() => {
    let dead = false;
    setLoading(true); setErr(null); setData(null);
    get('/api/analyze/usage', { path }).then((d) => { if (!dead) setData(d); }).catch((e) => { if (!dead) setErr(e.message); }).finally(() => { if (!dead) setLoading(false); });
    return () => { dead = true; };
  }, [path]);
  useEffect(() => {
    const el = wrap.current; if (!el) return;
    const ro = new ResizeObserver(() => setBox({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el); setBox({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
  }, [data]);

  const items = useMemo(() => (data ? data.items.filter((i) => i.size > 0) : []), [data]);
  const rects = useMemo(() => {
    if (!items.length) return [];
    const top = items.slice(0, 90).map((i, rank) => ({ ...i, value: i.size, rank }));
    const rest = items.slice(90);
    if (rest.length) top.push({ name: `${plural(rest.length, 'smaller item')}`, path: null, isDir: false, size: rest.reduce((n, i) => n + i.size, 0), value: rest.reduce((n, i) => n + i.size, 0), rank: 99, rest: true });
    return squarify(top, box.w, box.h);
  }, [items, box.w, box.h]);

  const drill = (it) => pane.showView('usage', true, it.path);
  const menu = (ev, it) => {
    ev.preventDefault();
    if (!it.path) return;
    app.showMenu(ev.clientX, ev.clientY, [
      it.isDir ? { label: 'Drill into folder', icon: 'pie', onClick: () => drill(it) } : null,
      { label: it.isDir ? 'Open in RSExplorer' : 'Show in folder', icon: 'folder', onClick: () => (it.isDir ? app.go(it.path) : app.go(parentPath(it.path), { select: it.path })) },
      { label: 'Copy path', icon: 'link', onClick: () => app.ops.copyPath([it]) },
      { type: 'sep' },
      { label: `Move to ${app.ops.trashName}`, icon: 'trash', danger: true, onClick: async () => { await app.ops.remove([it.path]); pane.showView('usage', false, path); setData(null); get('/api/analyze/usage', { path }).then(setData); } },
    ].filter(Boolean));
  };
  const segs = pathSegments(path);
  const color = (r) => (r.rest ? 'color-mix(in oklab, var(--text) 10%, var(--surface))'
    : r.isDir ? `color-mix(in oklab, oklch(.72 .1 ${hueFor(r.name)}) 52%, var(--surface))`
    : `color-mix(in oklab, var(--c-${kindOfExt(r.ext)}) 50%, var(--surface))`);

  return html`<div class="us">
    <header class="us-head">
      <div class="us-crumbs"><button class="tb" title="This PC" onClick=${() => pane.showHome()}><${Icon} n="home" size=${15} /></button>
        ${segs.map((s, i) => html`<span key=${s.path}><${Icon} n="chevR" size=${12} class="sep" /><button class=${cls('crumb', i === segs.length - 1 && 'last')} onClick=${() => pane.showView('usage', true, s.path)}>${s.label}</button></span>`)}</div>
      <div class="us-sum">${data ? html`<b>${fmtBytes(data.total)}</b><span>${plural(data.items.length, 'item')}</span>
        <span class=${cls('badge', data.source === 'index' && 'ok')} title=${data.source === 'index' ? 'Sizes come from the search index and are instant' : 'This folder is not indexed, so it was scanned live'}>${data.source === 'index' ? 'From index' : 'Scanned live'}</span>` : null}
        <button class="btn sm" onClick=${() => app.go(path)}><${Icon} n="folder" size=${14} /> Open in RSExplorer</button></div>
    </header>
    ${data?.partial && html`<div class="us-warn"><${Icon} n="alert" size=${14} /> Some folders were too big to finish measuring. <button class="link" onClick=${() => app.startIndex([path])}>Index this folder</button> for exact, instant results.</div>`}
    <div class="us-body">
      <div class="tm" ref=${wrap}>
        ${loading && html`<div class="tm-state"><span class="spin"></span> Measuring ${path}…</div>`}
        ${err && html`<div class="tm-state err"><${Icon} n="alert" /> ${err}</div>`}
        ${data && !items.length && !loading && html`<div class="tm-state">This folder is empty.</div>`}
        ${rects.map((r, i) => {
          const big = r.w > 84 && r.h > 40;
          return html`<div key=${r.path || 'rest'} class=${cls('tm-c', hot === r.path && 'hot', r.isDir && 'dir')} style=${{ left: `${r.x}px`, top: `${r.y}px`, width: `${r.w}px`, height: `${r.h}px`, '--bg': color(r) }}
            title=${`${r.name}\n${fmtBytes(r.size)}${data.total ? `  ·  ${((r.size / data.total) * 100).toFixed(1)}%` : ''}${r.isDir ? `\n${plural(r.files, 'file')}` : ''}`}
            onMouseEnter=${() => setHot(r.path)} onMouseLeave=${() => setHot(null)} onClick=${() => r.path && (r.isDir ? drill(r) : app.go(parentPath(r.path), { select: r.path }))}
            onContextMenu=${(ev) => menu(ev, r)}><div class="tm-in">${big && html`<b dir="auto">${r.name}</b><span>${fmtBytes(r.size)}</span>`}</div></div>`;
        })}
      </div>
      <aside class="us-list"><h4>Largest first</h4>
        ${items.slice(0, 200).map((it) => html`<div key=${it.path} class=${cls('us-row', hot === it.path && 'hot')} onMouseEnter=${() => setHot(it.path)} onMouseLeave=${() => setHot(null)}
          onClick=${() => (it.isDir ? drill(it) : app.go(parentPath(it.path), { select: it.path }))} onContextMenu=${(ev) => menu(ev, it)}>
          ${it.isDir ? html`<${FolderIcon} size=${18} />` : html`<${EntryIcon} e=${it} size=${18} />`}
          <div><span class="nm" dir="auto">${it.name}</span><div class="bar"><i style=${{ width: `${(it.size / (items[0]?.size || 1)) * 100}%` }}></i></div></div>
          <em>${fmtBytes(it.size)}</em></div>`)}
      </aside>
    </div>
  </div>`;
}
