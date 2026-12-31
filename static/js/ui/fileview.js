import { html, useEffect, useLayoutEffect, useMemo, useRef, useState } from '/vendor/preact.js';
import { app } from '../state/app.js';
import { useEmit } from '../lib/store.js';
import { Icon, EntryIcon, FileIcon, FolderIcon, kindOfExt, typeName, KIND_LABEL, previewKind } from '../lib/icons.js';
import { thumbUrl, rawUrl } from '../lib/api.js';
import { inApp, native } from '../lib/native.js';
import { clamp, cls, fmtBytes, fmtDate, parentPath, plural, samePath, baseName, splitExt } from '../lib/util.js';
import { entryMenu, backgroundMenu } from '../state/commands.js';

/* Windows draws thumbnails for these too: video frames, PDF pages, documents, program icons. */
const THUMB_KINDS = new Set(['image', 'video', 'pdf', 'doc', 'sheet', 'slide', 'exe']);
const NO_THUMB = new Set(['dll', 'sys', 'com', 'deb', 'rpm', 'dmg', 'apk', 'csv', 'tsv']);

/* ------------------------------ layout model ------------------------------ */

function buildLayout(pane, mode, width, rowH, iconSize) {
  const lines = [];
  const pos = new Map();
  let y = 0;
  const groups = pane.groups || [{ key: '', label: '', items: pane.items }];
  const grouped = !!pane.groups;
  if (mode === 'grid') {
    const pad = 14;
    const want = iconSize + 26;
    const cols = Math.max(1, Math.floor((width - pad * 2) / want));
    const cw = (width - pad * 2) / cols;
    const ch = iconSize + 74; // icon, two lines of name, size and padding
    y = pad - 4;
    for (const g of groups) {
      if (grouped) { lines.push({ t: 'h', y, h: 34, g }); y += 34; }
      for (let i = 0; i < g.items.length; i += cols) {
        const items = g.items.slice(i, i + cols);
        lines.push({ t: 'c', y, h: ch, items });
        items.forEach((e) => pos.set(e.path, { y, h: ch }));
        y += ch;
      }
    }
    return { lines, pos, total: y + pad, cols, cw, ch, pad };
  }
  for (const g of groups) {
    if (grouped) { lines.push({ t: 'h', y, h: 32, g }); y += 32; }
    for (const e of g.items) { lines.push({ t: 'r', y, h: rowH, e }); pos.set(e.path, { y, h: rowH }); y += rowH; }
  }
  return { lines, pos, total: y + 8, cols: 1 };
}

function firstLine(lines, y) {
  let lo = 0, hi = lines.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid].y + lines[mid].h <= y) lo = mid + 1; else hi = mid;
  }
  return lo;
}

/* --------------------------------- pieces --------------------------------- */

function Thumb({ e, size }) {
  const [bad, setBad] = useState(false);
  useEffect(() => setBad(false), [e.path, e.mtime]);
  const ok = !bad && e.size > 0 && (THUMB_KINDS.has(kindOfExt(e.ext)) || e.ext === 'lnk') && !NO_THUMB.has(e.ext);
  if (!ok) return html`<${FileIcon} ext=${e.ext} size=${size} />`;
  if (previewKind(e) === 'video') return html`<${VideoThumb} e=${e} size=${size} onBad=${() => setBad(true)} />`;
  const src = e.ext === 'svg' ? rawUrl(e.path) : thumbUrl(e, size > 150 ? 512 : 256);
  return html`<img class="thumb" src=${src} loading="lazy" decoding="async" draggable=${false} alt="" onError=${() => setBad(true)} />`;
}

/** A video tile: rest on it and move the mouse to skim through the video. */
function VideoThumb({ e, size, onBad }) {
  const [live, setLive] = useState(false);
  const [at, setAt] = useState(0);
  const timer = useRef(null), vid = useRef(null), want = useRef(0);
  useEffect(() => () => clearTimeout(timer.current), []);
  const seek = () => { const v = vid.current; if (v && v.duration && !v.seeking && Math.abs(v.currentTime - want.current * v.duration) > 0.15) v.currentTime = want.current * v.duration; };
  const move = (ev) => {
    const r = ev.currentTarget.getBoundingClientRect();
    want.current = clamp((ev.clientX - r.left) / r.width, 0, 0.995);
    setAt(want.current); seek();
  };
  return html`<span class="vthumb" onMouseEnter=${() => { timer.current = setTimeout(() => setLive(true), 220); }} onMouseLeave=${() => { clearTimeout(timer.current); setLive(false); }} onMouseMove=${move}>
    <img class="thumb" src=${thumbUrl(e, size > 150 ? 512 : 256)} loading="lazy" decoding="async" draggable=${false} alt="" onError=${onBad} />
    ${live && html`<video ref=${vid} src=${rawUrl(e.path)} muted preload="auto" onLoadedMetadata=${seek} onSeeked=${seek} onError=${() => setLive(false)}></video><i class="vbar"><b style=${{ width: `${at * 100}%` }}></b></i>`}
    ${!live && html`<${Icon} n="play" size=${clamp(Math.round(size * 0.1), 8, 14)} class="vplay" />`}</span>`;
}

function RenameInput({ pane, e }) {
  const ref = useRef(null);
  const done = useRef(false);
  useEffect(() => {
    const el = ref.current; if (!el) return;
    el.focus();
    const [stem] = e.isDir ? [e.name] : splitExt(e.name);
    el.setSelectionRange(0, stem.length);
  }, []);
  const commit = (value) => {
    if (done.current) return; done.current = true;
    pane.renaming = null; pane.emit();
    if (value && value !== e.name) app.ops.rename(e.path, value);
  };
  const cancel = () => { done.current = true; pane.renaming = null; pane.emit(); };
  return html`<input ref=${ref} class="rename" defaultValue=${e.name} spellcheck="false" autocomplete="off"
    onClick=${(ev) => ev.stopPropagation()} onDblClick=${(ev) => ev.stopPropagation()} onMouseDown=${(ev) => ev.stopPropagation()}
    onKeyDown=${(ev) => { ev.stopPropagation(); if (ev.key === 'Enter') commit(ev.currentTarget.value.trim()); else if (ev.key === 'Escape') cancel(); }}
    onBlur=${(ev) => commit(ev.currentTarget.value.trim())} />`;
}

function Name({ pane, e, tokens }) {
  if (pane.renaming === e.path) return html`<${RenameInput} pane=${pane} e=${e} />`;
  if (!tokens?.length) return html`<span class="nm" dir="auto">${e.name}</span>`;
  const low = e.name.toLowerCase();
  const marks = [];
  for (const t of tokens) { const i = low.indexOf(t); if (i >= 0) marks.push([i, i + t.length]); }
  if (!marks.length) return html`<span class="nm" dir="auto">${e.name}</span>`;
  marks.sort((a, b) => a[0] - b[0]);
  const out = []; let at = 0;
  for (const [s, en] of marks) { if (s < at) continue; out.push(e.name.slice(at, s), html`<mark>${e.name.slice(s, en)}</mark>`); at = en; }
  out.push(e.name.slice(at));
  return html`<span class="nm" dir="auto">${out}</span>`;
}

function Marks({ e }) {
  return html`${e.label && html`<span class="lbl-dot" style=${{ background: `var(--lbl-${e.label}, ${e.label})` }} title=${`Label: ${e.label}`}></span>`}
    ${e.star && html`<${Icon} n="star" size=${12} class="star-i" fill=${true} />`}
    ${e.link && html`<${Icon} n="link" size=${12} class="link-i" />`}`;
}

const COL_DEFS = {
  mtime: { label: 'Date modified', get: (e) => fmtDate(e.mtime) },
  ctime: { label: 'Date created', get: (e) => fmtDate(e.ctime) },
  type: { label: 'Type', get: (e) => typeName(e) },
  size: { label: 'Size', align: 'right' },
  loc: { label: 'Location', get: (e) => parentPath(e.path) || '' },
};

/* -------------------------------- component ------------------------------- */

export function FileView({ pane }) {
  useEmit(pane, app);
  const host = useRef(null);
  const upload = useRef(null);
  const press = useRef({ pending: null });
  const [box, setBox] = useState({ w: 800, h: 500, real: false });
  const [top, setTop] = useState(0);
  const [lasso, setLasso] = useState(null);
  const [drop, setDrop] = useState(null);
  const [resize, setResize] = useState(null);
  const s = app.settings;
  const mode = pane.viewMode;
  const searching = pane.view === 'search';
  const rowH = mode === 'compact' ? 26 : s.density === 'compact' ? 28 : 34;
  const iconSize = s.iconSize;

  /* measure */
  useLayoutEffect(() => {
    const el = host.current; if (!el) return;
    const ro = new ResizeObserver(() => setBox({ w: el.clientWidth, h: el.clientHeight, real: true }));
    ro.observe(el); setBox({ w: el.clientWidth, h: el.clientHeight, real: true });
    return () => ro.disconnect();
  }, []);

  const layout = useMemo(() => buildLayout(pane, mode, box.w, rowH, iconSize),
    [pane, pane.itemsRev, mode, box.w, rowH, iconSize, pane.groups ? pane.groupBy : '']);
  useEffect(() => { pane.cols = layout.cols || 1; }, [pane, layout.cols]);

  /* columns for list modes, dropping the least useful ones when the pane is narrow */
  const cols = useMemo(() => {
    let list = [];
    const on = s.cols;
    if (mode === 'compact') list = ['mtime', 'size'];
    else { if (on.mtime) list.push('mtime'); if (on.ctime) list.push('ctime'); if (on.type) list.push('type'); if (on.size) list.push('size'); }
    if (searching) list.unshift('loc');
    const need = () => 240 + list.reduce((n, k) => n + (s.colW[k] || 120), 0) + 24 * (list.length + 1);
    for (const drop of ['ctime', 'type', 'loc', 'mtime']) { if (need() > box.w && list.includes(drop) && list.length > 1) list = list.filter((k) => k !== drop); }
    return list;
  }, [s.cols, s.colW, mode, searching, box.w]);
  const widths = cols.map((k) => (resize?.k === k ? resize.w : s.colW[k] || 120));
  const tpl = `minmax(200px, 1fr) ${widths.map((w) => `${w}px`).join(' ')}`;
  const minW = Math.min(box.w, 200 + widths.reduce((a, b) => a + b, 0) + 24 * (cols.length + 1));

  /* scroll */
  const onScroll = (ev) => { const t = ev.currentTarget.scrollTop; pane.scrollTop = t; setTop(t); };
  // Before the next paint, so another tab never shows its top first.
  useLayoutEffect(() => { const el = host.current; if (el) { el.scrollTop = pane.scrollTop || 0; setTop(el.scrollTop); } }, [pane, pane.path, pane.view, box.real]);
  useEffect(() => {
    const p = pane.scrollTo; if (!p) return;
    const el = host.current, at = layout.pos.get(p); if (!el || !at) return;
    const head = mode === 'grid' ? 0 : 30;
    const viewH = el.clientHeight - head;
    if (at.y < el.scrollTop) el.scrollTop = Math.max(0, at.y - 4);
    else if (at.y + at.h > el.scrollTop + viewH) el.scrollTop = at.y + at.h - viewH + 6;
    pane.scrollTo = null;
  });

  const range = useMemo(() => {
    const a = firstLine(layout.lines, top - 240);
    let b = firstLine(layout.lines, top + box.h + 240);
    b = Math.min(layout.lines.length, b + 2);
    return [a, b];
  }, [layout, top, box.h]);

  /* ---------------------------- pointer handling --------------------------- */

  const entryAt = (el) => { const n = el?.closest?.('[data-path]'); return n ? pane.map.get(n.dataset.path) : null; };
  const focus = () => app.focusSide(pane.side);
  // The filter matches nothing: there is nothing here to select, drag or right-click.
  const quiet = pane.view === 'browse' && !!pane.filter && !pane.items.length;

  const onMouseDown = (ev) => {
    focus();
    // Keep the cursor in the filter box, so typing and Enter go on working.
    if (quiet) { ev.preventDefault(); return; }
    if (ev.target.closest('.rename, .col-resize, .grp')) return;
    const e = entryAt(ev.target);
    press.current = { pending: null };
    if (ev.button === 1) { if (e?.isDir) { ev.preventDefault(); app.newTab(e.path, { activate: false }); } return; }
    if (ev.button === 2) { if (e && !pane.sel.has(e.path)) pane.selectOnly([e.path]); return; }
    if (ev.button !== 0) return;
    if (e) {
      if (ev.ctrlKey || ev.metaKey) pane.toggle(e.path);
      else if (ev.shiftKey) pane.selectRange(e.path);
      else if (!pane.sel.has(e.path)) pane.selectOnly([e.path]);
      else press.current.pending = e.path;
      return;
    }
    // Background: start a rubber band (ignore clicks on the scrollbar).
    const el = host.current, rect = el.getBoundingClientRect();
    if (ev.clientX > rect.left + el.clientWidth || ev.clientY > rect.top + el.clientHeight) return;
    if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur?.();
    if (!pane.items.length) return;
    const base = ev.ctrlKey || ev.metaKey || ev.shiftKey ? new Set(pane.sel) : new Set();
    if (!base.size) pane.clearSel();
    const head = mode === 'grid' ? 0 : 30;
    const start = { x: ev.clientX - rect.left + el.scrollLeft, y: ev.clientY - rect.top + el.scrollTop - head };
    let moved = false;
    const move = (m) => {
      const cur = { x: m.clientX - rect.left + el.scrollLeft, y: m.clientY - rect.top + el.scrollTop - head };
      if (!moved && Math.hypot(cur.x - start.x, cur.y - start.y) < 4) return;
      moved = true;
      const r = { x1: Math.min(start.x, cur.x), y1: Math.min(start.y, cur.y), x2: Math.max(start.x, cur.x), y2: Math.max(start.y, cur.y) };
      setLasso(r);
      const hit = new Set(base);
      const a = firstLine(layout.lines, r.y1), b = firstLine(layout.lines, r.y2) + 1;
      for (let i = a; i < Math.min(b, layout.lines.length); i++) {
        const ln = layout.lines[i];
        if (ln.t === 'r') { if (ln.y + ln.h > r.y1 && ln.y < r.y2) hit.add(ln.e.path); }
        else if (ln.t === 'c' && ln.y + ln.h > r.y1 && ln.y < r.y2) {
          ln.items.forEach((it, j) => {
            const x0 = layout.pad + j * layout.cw;
            if (x0 + layout.cw > r.x1 && x0 < r.x2) hit.add(it.path);
          });
        }
      }
      pane.setSelection(hit);
      // auto-scroll near edges
      if (m.clientY < rect.top + 24) el.scrollTop -= 14; else if (m.clientY > rect.bottom - 24) el.scrollTop += 14;
    };
    const up = () => { window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); setLasso(null); };
    window.addEventListener('mousemove', move); window.addEventListener('mouseup', up);
  };

  const onClick = (ev) => {
    const p = press.current.pending;
    if (p && !ev.ctrlKey && !ev.shiftKey && !ev.metaKey) pane.selectOnly([p]);
    press.current.pending = null;
  };

  const onDblClick = (ev) => {
    if (ev.target.closest('.rename, .col-resize')) return;
    const e = entryAt(ev.target);
    if (e) app.ops.open(e, { pane });
  };

  const onContextMenu = (ev) => {
    ev.preventDefault(); focus();
    if (quiet || ev.target.closest('.rename')) return;
    const e = entryAt(ev.target);
    if (e) {
      if (!pane.sel.has(e.path)) pane.selectOnly([e.path]);
      app.showMenu(ev.clientX, ev.clientY, entryMenu(pane.selectedEntries()));
    } else {
      pane.clearSel();
      if (pane.view === 'browse') app.showMenu(ev.clientX, ev.clientY, backgroundMenu());
    }
  };

  /* ------------------------------ drag and drop ---------------------------- */

  const dropTargetOf = (ev) => {
    const n = ev.target.closest?.('[data-path]');
    if (n && n.dataset.dir === '1') return n.dataset.path;
    return pane.view === 'browse' ? pane.path : null;
  };
  const onDragStart = (ev) => {
    const n = ev.target.closest?.('[data-path]');
    if (!n) return;
    press.current.pending = null;
    const path = n.dataset.path;
    const paths = pane.sel.has(path) ? pane.selectedPaths() : [path];
    if (!pane.sel.has(path)) pane.selectOnly([path]);
    app.drag = { paths, side: pane.side };
    // A real Windows drag, so files can be dropped into any program as well as in here.
    if (inApp) { ev.preventDefault(); native('drag', { paths }); return; }
    ev.dataTransfer.setData('text/plain', paths.join('\n'));
    ev.dataTransfer.effectAllowed = 'copyMove';
    const ghost = document.createElement('div');
    ghost.className = 'drag-ghost';
    ghost.textContent = paths.length === 1 ? baseName(paths[0]) : plural(paths.length, 'item');
    document.body.appendChild(ghost);
    ev.dataTransfer.setDragImage(ghost, -8, -8);
    setTimeout(() => ghost.remove(), 0);
  };
  const onDragOver = (ev) => {
    const internal = !!app.drag;
    const hasFiles = ev.dataTransfer.types.includes('Files');
    if (!internal && !hasFiles) return;
    const t = quiet ? null : dropTargetOf(ev);
    if (!t || (internal && app.drag.paths.some((p) => samePath(p, t)))) { if (drop) setDrop(null); return; }
    ev.preventDefault();
    ev.dataTransfer.dropEffect = hasFiles && !internal ? 'copy' : (ev.ctrlKey || ev.metaKey ? 'copy' : 'move');
    if (drop !== t) setDrop(t);
  };
  const onDragLeave = (ev) => { if (!ev.currentTarget.contains(ev.relatedTarget)) setDrop(null); };
  const onDrop = (ev) => {
    const t = quiet ? null : dropTargetOf(ev);
    setDrop(null);
    if (!t) return;
    ev.preventDefault();
    if (app.drag) { const paths = app.drag.paths; app.drag = null; app.ops.drop(paths, t, ev); }
    else if (ev.dataTransfer.types.includes('Files')) app.ops.dropFiles(ev, t);
  };
  const onDragEnd = () => { app.drag = null; setDrop(null); };

  /* ctrl + wheel zooms icons */
  const onWheel = (ev) => {
    if (mode === 'grid' && (ev.ctrlKey || ev.metaKey)) {
      ev.preventDefault();
      app.setSettings({ iconSize: clamp(Math.round(iconSize - ev.deltaY / 4), 56, 240) });
    }
  };
  useEffect(() => {
    const el = host.current; if (!el) return;
    const h = (e) => onWheel(e);
    el.addEventListener('wheel', h, { passive: false });
    return () => el.removeEventListener('wheel', h);
  });

  useEffect(() => {
    const pick = () => { if (app.pane === pane) upload.current?.click(); };
    window.addEventListener('fx:pick-upload', pick);
    return () => window.removeEventListener('fx:pick-upload', pick);
  }, [pane]);

  /* header interactions */
  const startResize = (k, ev) => {
    ev.preventDefault(); ev.stopPropagation();
    const x0 = ev.clientX, w0 = s.colW[k] || 120;
    let w = w0;
    const move = (m) => { w = clamp(w0 - (m.clientX - x0), 60, 520); setResize({ k, w }); };
    const up = () => { window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); setResize(null); app.setSettings({ colW: { ...s.colW, [k]: w } }); };
    window.addEventListener('mousemove', move); window.addEventListener('mouseup', up);
  };
  const headerMenu = (ev) => {
    ev.preventDefault();
    const toggle = (k) => app.setSettings({ cols: { ...s.cols, [k]: !s.cols[k] } });
    app.showMenu(ev.clientX, ev.clientY, [
      { label: 'Date modified', check: s.cols.mtime, onClick: () => toggle('mtime') },
      { label: 'Date created', check: s.cols.ctime, onClick: () => toggle('ctime') },
      { label: 'Type', check: s.cols.type, onClick: () => toggle('type') },
      { label: 'Size', check: s.cols.size, onClick: () => toggle('size') },
    ]);
  };

  /* ---------------------------------- render ---------------------------------- */

  const tokens = searching && pane.search?.q ? pane.search.q.toLowerCase().replace(/"/g, '').split(/[\s\\/*]+/).filter((t) => t && !t.startsWith('-') && !/^\w+:/.test(t)) : null;
  const clipCut = (p) => app.ops.isCut(p);
  const cell = (k, e) => {
    if (k === 'size') {
      const n = e.isDir ? (pane.dirSizes.get(e.path) ?? e.dirSize) : e.size;
      return html`<div class="c c-size">${n === undefined ? '' : fmtBytes(n)}</div>`;
    }
    if (k === 'loc') return html`<div class="c c-loc" title=${parentPath(e.path)}>${parentPath(e.path)}</div>`;
    return html`<div class=${'c c-' + k}>${COL_DEFS[k].get(e)}</div>`;
  };

  const sortedBy = searching ? pane.search?.sortKey : pane.sortKey;
  const visible = layout.lines.slice(range[0], range[1]);
  const showHead = mode !== 'grid' && pane.items.length > 0;
  const empty = !pane.loading && !pane.error && pane.items.length === 0;

  return html`<div class=${cls('fv', 'mode-' + mode, drop === pane.path && 'drop-bg', pane.side === app.side && 'active')} ref=${host} tabIndex="-1"
      onScroll=${onScroll} onMouseDown=${onMouseDown} onClick=${onClick} onDblClick=${onDblClick} onContextMenu=${onContextMenu}
      onDragStart=${onDragStart} onDragOver=${onDragOver} onDragLeave=${onDragLeave} onDrop=${onDrop} onDragEnd=${onDragEnd}
      style=${{ '--tpl': tpl, '--minw': `${minW}px`, '--icon': `${iconSize}px`, '--rowh': `${rowH}px` }}>
    ${showHead && html`<div class="fv-head" onContextMenu=${headerMenu}>
      <div class=${cls('h', 'h-name', sortedBy === 'name' && 'on')} onClick=${() => pane.setSort('name')}>Name<${SortArrow} pane=${pane} k="name" /></div>
      ${cols.map((k) => html`<div class=${cls('h', 'h-' + k, k === 'size' && 'right', sortedBy === k && 'on')} onClick=${() => k !== 'loc' && pane.setSort(k)}>
        ${COL_DEFS[k].label}<${SortArrow} pane=${pane} k=${k} /><span class="col-resize" onMouseDown=${(ev) => startResize(k, ev)} onClick=${(ev) => ev.stopPropagation()}></span></div>`)}
    </div>`}
    <div class="fv-canvas" style=${{ height: `${layout.total}px` }}>
      ${visible.map((ln) => {
        if (ln.t === 'h') return html`<div class="grp" key=${'g' + ln.g.key} style=${{ top: `${ln.y}px`, height: `${ln.h}px` }}><span>${ln.g.label}</span><em>${ln.g.items.length}</em></div>`;
        if (ln.t === 'r') {
          const e = ln.e;
          return html`<div key=${e.path} class=${cls('row', pane.sel.has(e.path) && 'sel', pane.cursor === e.path && 'cur', clipCut(e.path) && 'is-cut', drop === e.path && e.isDir && 'drop-on', e.hidden && 'is-hidden')}
            data-path=${e.path} data-dir=${e.isDir ? 1 : 0} draggable=${pane.renaming !== e.path} style=${{ top: `${ln.y}px`, height: `${ln.h}px` }} role="row" aria-selected=${pane.sel.has(e.path)}>
            <div class="c c-name"><${EntryIcon} e=${e} size=${mode === 'compact' ? 16 : 20} /><${Name} pane=${pane} e=${e} tokens=${tokens} /><${Marks} e=${e} /></div>
            ${cols.map((k) => cell(k, e))}
          </div>`;
        }
        return html`<div class="cells" key=${'l' + ln.y} style=${{ top: `${ln.y}px`, height: `${ln.h}px`, paddingLeft: `${layout.pad}px`, gridTemplateColumns: `repeat(${layout.cols}, ${layout.cw}px)` }}>
          ${ln.items.map((e) => html`<div key=${e.path} class=${cls('cell', pane.sel.has(e.path) && 'sel', pane.cursor === e.path && 'cur', clipCut(e.path) && 'is-cut', drop === e.path && e.isDir && 'drop-on', e.hidden && 'is-hidden')}
            data-path=${e.path} data-dir=${e.isDir ? 1 : 0} draggable=${pane.renaming !== e.path} title=${e.name}>
            <div class="cell-ico" style=${{ height: `${iconSize}px` }}>${e.isDir ? html`<${FolderIcon} size=${Math.round(iconSize * 0.8)} color=${e.label} name=${e.name} />` : html`<${Thumb} e=${e} size=${Math.round(iconSize * 0.8)} />`}</div>
            <div class="cell-name"><${Name} pane=${pane} e=${e} tokens=${tokens} /></div>
            <div class="cell-sub"><${Marks} e=${e} />${e.isDir ? (e.dirSize !== undefined ? fmtBytes(e.dirSize) : 'Folder') : fmtBytes(e.size)}</div>
          </div>`)}
        </div>`;
      })}
      ${lasso && html`<div class="lasso" style=${{ left: `${lasso.x1}px`, top: `${lasso.y1}px`, width: `${lasso.x2 - lasso.x1}px`, height: `${lasso.y2 - lasso.y1}px` }}></div>`}
    </div>
    ${pane.loading && !pane.data && html`<${Skeleton} rowH=${rowH} />`}
    ${empty && html`<${EmptyState} pane=${pane} />`}
    ${pane.error && html`<${ErrorState} pane=${pane} />`}
    <input ref=${upload} type="file" multiple hidden onChange=${(ev) => { const f = [...ev.currentTarget.files]; ev.currentTarget.value = ''; if (pane.cwd) app.ops.uploadFiles(f, pane.cwd); }} />
    ${drop === pane.path && pane.view === 'browse' && html`<div class="drop-hint">Drop into <b>${baseName(pane.path) || pane.path}</b><span>${app.drag ? 'Ctrl copies, Shift moves' : 'Shift moves instead of copying'}</span></div>`}
  </div>`;
}

function SortArrow({ pane, k }) {
  const s = pane.view === 'search' ? pane.search : pane;
  if (!s || s.sortKey !== k) return null;
  return html`<${Icon} n=${s.sortDir > 0 ? 'chevU' : 'chevD'} size=${12} class="sort-i" />`;
}

function Skeleton({ rowH }) {
  return html`<div class="skeleton" aria-hidden="true">${Array.from({ length: 14 }, (_, i) => html`<div class="sk-row" style=${{ height: `${rowH}px` }}><i></i><b style=${{ width: `${28 + ((i * 37) % 34)}%` }}></b></div>`)}</div>`;
}

function EmptyState({ pane }) {
  if (pane.view === 'search') return null;
  const filtered = !!pane.filter;
  const hidden = !app.settings.showHidden && (pane.data?.entries || []).some((e) => e.hidden);
  if (filtered) {
    return html`<div class="empty">
      <div class="empty-art"><${Icon} n="filter" size=${34} /></div>
      <h3>Nothing here matches “${pane.filter}”</h3>
      <p>The filter only looks at this folder. It may be deeper, or somewhere else.</p>
      <div class="empty-actions">
        <button class="btn primary" onClick=${() => pane.searchFromFilter('here')}>Search subfolders <kbd>Enter</kbd></button>
        <button class="btn" onClick=${() => pane.searchFromFilter('all')}>Search the whole PC <kbd>Shift Enter</kbd></button>
        <button class="btn" onClick=${() => pane.setFilter('')}>Clear filter <kbd>Esc</kbd></button>
      </div></div>`;
  }
  return html`<div class="empty">
    <div class="empty-art"><${FolderIcon} size=${64} /></div>
    <h3>This folder is empty</h3>
    <p>Drop or paste files here, or create something new.</p>
    <div class="empty-actions">
      <button class="btn" onClick=${() => app.ops.newFolder(pane)}><${Icon} n="folderPlus" /> New folder</button>
      <button class="btn" onClick=${() => app.ops.newFile(pane)}><${Icon} n="filePlus" /> New file</button>
      ${hidden && html`<button class="btn" onClick=${() => app.setSettings({ showHidden: true })}><${Icon} n="eye" /> Show hidden files</button>`}
    </div></div>`;
}

function ErrorState({ pane }) {
  const e = pane.error;
  const par = parentPath(pane.path);
  const denied = e.status === 403 || /denied|permission/i.test(e.message);
  return html`<div class="empty error">
    <div class="empty-art"><${Icon} n=${denied ? 'lock' : 'alert'} size=${40} /></div>
    <h3>${denied ? 'You don’t have access to this folder' : 'This folder can’t be opened'}</h3>
    <p class="mono">${pane.path}</p><p>${e.message}</p>
    <div class="empty-actions">
      <button class="btn" onClick=${() => pane.reload()}><${Icon} n="refresh" /> Try again</button>
      ${par && html`<button class="btn" onClick=${() => pane.open(par)}><${Icon} n="up" /> Go up</button>`}
      ${pane.canBack() && html`<button class="btn" onClick=${() => pane.back()}><${Icon} n="back" /> Back</button>`}
    </div></div>`;
}
