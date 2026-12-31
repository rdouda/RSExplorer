import { html, useEffect, useMemo, useRef, useState } from '/vendor/preact.js';
import { get, rawUrl, thumbUrl } from '../lib/api.js';
import { Icon, EntryIcon, FileIcon, FolderIcon, previewKind } from '../lib/icons.js';
import { app } from '../state/app.js';
import { ArchiveView } from './archive.js';
import { Player, Cover } from './player.js';
import { media, playable } from '../state/media.js';
import { useEmit } from '../lib/store.js';
import { highlight, languageOf } from '../lib/highlight.js';
import { renderMarkdown } from '../lib/markdown.js';
import { clamp, cls, fmtBytes, fmtDuration, parentPath, plural } from '../lib/util.js';

/* A small promise cache so flipping between files is instant. */
const cache = new Map();
export const clearPreviews = () => cache.clear();
function cached(key, loader) {
  if (cache.has(key)) return cache.get(key);
  const p = loader();
  cache.set(key, p);
  if (cache.size > 48) cache.delete(cache.keys().next().value);
  p.catch(() => cache.delete(key));
  return p;
}

function useLoad(key, loader) {
  const [s, setS] = useState({ loading: true });
  useEffect(() => {
    let dead = false;
    setS({ loading: true });
    cached(key, loader).then((data) => !dead && setS({ data })).catch((e) => !dead && setS({ error: e.message || 'Could not load preview' }));
    return () => { dead = true; };
  }, [key]);
  return s;
}

const Loading = () => html`<div class="pv-state"><span class="spin"></span></div>`;
const Failed = ({ msg, e }) => html`<div class="pv-state"><${EntryIcon} e=${e} size=${56} /><p>${msg}</p></div>`;

/* ---------------------------------- image viewer ------------------------------- */

export function ImageViewer({ src, alt, onSize }) {
  const [v, setV] = useState({ s: 1, x: 0, y: 0, r: 0 });
  const [fail, setFail] = useState(false);
  const box = useRef(null);
  const drag = useRef(null);
  useEffect(() => { setV({ s: 1, x: 0, y: 0, r: 0 }); setFail(false); }, [src]);
  const zoom = (f, cx = 0, cy = 0) => setV((p) => {
    const s = clamp(p.s * f, 0.2, 24);
    const k = s / p.s;
    return { ...p, s, x: cx - (cx - p.x) * k, y: cy - (cy - p.y) * k };
  });
  const onWheel = (e) => {
    e.preventDefault();
    const r = box.current.getBoundingClientRect();
    zoom(e.deltaY < 0 ? 1.15 : 1 / 1.15, e.clientX - r.left - r.width / 2, e.clientY - r.top - r.height / 2);
  };
  useEffect(() => {
    const el = box.current; if (!el) return;
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  });
  // Hold to pan. A release can get lost (menu, lost focus), so a move with no button held ends it too.
  const moved = useRef(false);
  const down = (e) => { if (e.button !== 0) return; moved.current = false; drag.current = { x: e.clientX - v.x, y: e.clientY - v.y, fromX: e.clientX, fromY: e.clientY }; e.currentTarget.setPointerCapture(e.pointerId); box.current.classList.add('panning'); };
  const up = () => { drag.current = null; box.current?.classList.remove('panning'); };
  const move = (e) => {
    const d = drag.current;
    if (!d) return;
    if (!(e.buttons & 1)) return up();
    if (Math.abs(e.clientX - d.fromX) + Math.abs(e.clientY - d.fromY) > 4) moved.current = true;
    const x = e.clientX - d.x, y = e.clientY - d.y;
    setV((p) => ({ ...p, x, y }));
  };
  // Not `dblclick`: the browser fires it only for the second click of a quick run, so a
  // second double-click right after the first one (clicks 3 and 4) would be lost.
  const click = (e) => {
    if (e.detail === 0 || e.detail % 2 || moved.current) return;
    setV((p) => (p.s === 1 ? { ...p, s: 2.5, x: 0, y: 0 } : { s: 1, x: 0, y: 0, r: p.r }));
  };
  if (fail) return html`<div class="pv-state"><${Icon} n="image" size=${40} /><p>This image can’t be displayed by the browser.</p></div>`;
  return html`<div class="imgv" ref=${box} onPointerDown=${down} onPointerMove=${move} onPointerUp=${up} onPointerCancel=${up} onLostPointerCapture=${up} onClick=${click}>
    <img class=${v.r % 180 ? 'turned' : ''} src=${src} alt=${alt || ''} draggable=${false} style=${{ transform: `translate(-50%, -50%) translate(${v.x}px, ${v.y}px) scale(${v.s}) rotate(${v.r}deg)`, cursor: v.s > 1 ? 'grab' : 'zoom-in' }}
      onLoad=${(e) => onSize && onSize(e.currentTarget.naturalWidth, e.currentTarget.naturalHeight)} onError=${() => setFail(true)} />
    <div class="imgv-bar" onPointerDown=${(e) => e.stopPropagation()} onClick=${(e) => e.stopPropagation()}>
      <button class="tb" aria-label="Zoom out" onClick=${() => zoom(1 / 1.3)}><${Icon} n="minus" size=${15} /></button>
      <button class="tb" onClick=${() => setV((p) => ({ ...p, s: 1, x: 0, y: 0 }))} title="Fit to window">${Math.round(v.s * 100)}%</button>
      <button class="tb" aria-label="Zoom in" onClick=${() => zoom(1.3)}><${Icon} n="plus" size=${15} /></button>
      <button class="tb" aria-label="Rotate" onClick=${() => setV((p) => ({ ...p, r: (p.r + 90) % 360 }))}><${Icon} n="refresh" size=${15} /></button>
    </div>
  </div>`;
}

/* -------------------------------------- text ------------------------------------- */

function CodeBlock({ code, ext, name }) {
  const lines = useMemo(() => code.split('\n').length, [code]);
  const body = useMemo(() => highlight(code, languageOf(name, ext, code)), [code, ext, name]);
  const nums = useMemo(() => Array.from({ length: Math.min(lines, 50000) }, (_, i) => i + 1).join('\n'), [lines]);
  return html`<div class="code"><pre class="ln" aria-hidden="true">${nums}</pre><pre class="src"><code dangerouslySetInnerHTML=${{ __html: body }}></code></pre></div>`;
}

function TextPreview({ e, large, onMeta }) {
  const max = large ? 1024 * 1024 : 64 * 1024;
  const st = useLoad(`t|${e.path}|${e.mtime}|${e.size}|${max}`, () => get('/api/file/text', { path: e.path, max }));
  const [raw, setRaw] = useState(false);
  useEffect(() => setRaw(false), [e.path]);
  const k = previewKind(e);
  const d = st.data;
  const content = useMemo(() => {
    if (!d?.isText) return '';
    if (k === 'json' && !d.truncated && d.content.length < 600_000) { try { return JSON.stringify(JSON.parse(d.content), null, 2); } catch (_) { /* show raw */ } }
    return d.content;
  }, [d, k]);
  useEffect(() => { if (d?.isText && onMeta) onMeta({ lines: d.content.split('\n').length, encoding: d.encoding }); }, [d]);
  if (st.loading) return html`<${Loading} />`;
  if (st.error) return html`<${Failed} e=${e} msg=${st.error} />`;
  if (!d.isText) return large ? html`<${HexPreview} e=${e} large />` : html`<div class="pv-state"><${EntryIcon} e=${e} size=${56} /><p>Binary file — press Space for a hex view.</p></div>`;
  if (k === 'markdown' && !raw) {
    return html`<div class=${cls('md', large && 'large')}>
      ${large && html`<button class="btn sm md-toggle" onClick=${() => setRaw(true)}>View source</button>`}
      <div dangerouslySetInnerHTML=${{ __html: renderMarkdown(d.content, { baseDir: parentPath(e.path) || '' }) }}></div></div>`;
  }
  return html`<div class=${cls('pv-text', large && 'large')}>
    ${k === 'markdown' && large && html`<button class="btn sm md-toggle" onClick=${() => setRaw(false)}>View rendered</button>`}
    <${CodeBlock} code=${content} ext=${k === 'json' ? 'json' : e.ext} name=${e.name} />
    ${d.truncated && html`<div class="pv-note">Showing the first ${fmtBytes(max)} of ${fmtBytes(d.size)}</div>`}
  </div>`;
}

/* ---------------------------------------- csv ------------------------------------ */

function parseCsv(text, delim) {
  const rows = []; let row = [], cur = '', q = false;
  for (let i = 0; i < text.length && rows.length < 400; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
    else if (c === '"') q = true;
    else if (c === delim) { row.push(cur); cur = ''; }
    else if (c === '\n') { row.push(cur.replace(/\r$/, '')); rows.push(row); row = []; cur = ''; }
    else cur += c;
  }
  if (cur || row.length) { row.push(cur); rows.push(row); }
  return rows;
}

function CsvPreview({ e, large }) {
  const st = useLoad(`t|${e.path}|${e.mtime}|${e.size}|${large ? 1048576 : 65536}`, () => get('/api/file/text', { path: e.path, max: large ? 1048576 : 65536 }));
  if (st.loading) return html`<${Loading} />`;
  if (st.error || !st.data.isText) return html`<${Failed} e=${e} msg=${st.error || 'Not a text file'} />`;
  const first = st.data.content.split('\n', 1)[0];
  const delim = e.ext === 'tsv' || (first.match(/\t/g) || []).length > (first.match(/[,;]/g) || []).length ? '\t' : ((first.match(/;/g) || []).length > (first.match(/,/g) || []).length ? ';' : ',');
  const rows = parseCsv(st.data.content, delim);
  const head = rows[0] || [];
  return html`<div class=${cls('csv', large && 'large')}><table><thead><tr>${head.slice(0, 40).map((h) => html`<th>${h}</th>`)}</tr></thead>
    <tbody>${rows.slice(1, large ? 400 : 60).map((r) => html`<tr>${r.slice(0, 40).map((c) => html`<td>${c}</td>`)}</tr>`)}</tbody></table>
    ${(rows.length > (large ? 400 : 60) || st.data.truncated) && html`<div class="pv-note">Showing the first ${(large ? 399 : 59)} rows</div>`}</div>`;
}

/* --------------------------------------- hex ------------------------------------- */

function HexPreview({ e, large }) {
  const len = large ? 4096 : 512;
  const st = useLoad(`h|${e.path}|${e.mtime}|${len}`, () => get('/api/file/hex', { path: e.path, len }));
  if (st.loading) return html`<${Loading} />`;
  if (st.error) return html`<${Failed} e=${e} msg=${st.error} />`;
  const hex = st.data.hex;
  const rows = [];
  for (let o = 0; o < hex.length / 2; o += 16) {
    const bytes = [];
    for (let i = o; i < Math.min(o + 16, hex.length / 2); i++) bytes.push(parseInt(hex.substr(i * 2, 2), 16));
    rows.push(html`<div class="hx"><span class="o">${(st.data.offset + o).toString(16).padStart(8, '0')}</span>
      <span class="b">${bytes.map((b, i) => (i === 8 ? '  ' : ' ') + b.toString(16).padStart(2, '0')).join('')}${' '.repeat(Math.max(0, 16 - bytes.length) * 3 + (bytes.length <= 8 ? 1 : 0))}</span>
      <span class="a">${bytes.map((b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : '·')).join('')}</span></div>`);
  }
  return html`<div class=${cls('hexv mono', large && 'large')}>${rows}<div class="pv-note">First ${fmtBytes(hex.length / 2)} of ${fmtBytes(st.data.size)}</div></div>`;
}

/* ------------------------------------- archives ---------------------------------- */

function ArchivePreview({ e }) {
  const st = useLoad(`a|${e.path}|${e.mtime}|${e.size}`, () => get('/api/archive/list', { path: e.path, quick: 1 }));
  if (st.loading) return html`<${Loading} />`;
  if (st.error) return html`<${Failed} e=${e} msg=${st.error} />`;
  const d = st.data;
  const total = d.entries.reduce((n, x) => n + (x.size || 0), 0);
  return html`<div class="arc">
    <div class="arc-sum"><b>${plural(d.total, 'entry', 'entries')}${d.truncated ? ' so far' : ''}</b><span>${fmtBytes(total)} uncompressed, ${fmtBytes(e.size)} packed</span></div>
    <div class="arc-list">${d.entries.slice(0, 120).map((x) => html`<div class="arc-row"><${x.isDir ? FolderIcon : FileIcon} size=${16} ext=${x.name.split('.').pop()} />
      <span class="ell" dir="auto" title=${x.name}>${x.name}</span><em>${x.isDir || x.size == null ? '' : fmtBytes(x.size)}</em></div>`)}
      ${d.total > 120 && html`<div class="pv-note">and ${(d.total - 120).toLocaleString()} more…</div>`}</div></div>`;
}

/* -------------------------------------- media ----------------------------------- */

function MediaPreview({ e, kind, large, onMeta, onUnplayable }) {
  const [bad, setBad] = useState(false);
  if (large) return html`<${Player} e=${e} kind=${kind} onMeta=${onMeta} />`;
  if (bad) return html`<${PicturePreview} e=${e} />`;
  const src = rawUrl(e.path);
  const meta = (ev) => onMeta && onMeta({ duration: ev.currentTarget.duration, w: ev.currentTarget.videoWidth, h: ev.currentTarget.videoHeight });
  // Plays silently as soon as the file is selected; a click opens it with sound.
  if (kind === 'video') return html`<div class="pv-vid" onClick=${() => app.ops.open(e)} title="Click to play with sound"><video class="pv-media" src=${src} poster=${thumbUrl(e, 640)} muted loop autoplay=${app.settings.autoplay} preload="metadata" onLoadedMetadata=${meta} onError=${() => setBad(true)} playsinline></video><${Icon} n="play" size=${20} class="vplay" /></div>`;
  return html`<${AudioTile} e=${e} src=${src} meta=${meta} />`;
}

/** Cover art and a play button: the sound itself belongs to the player at the bottom. */
function AudioTile({ e, src, meta }) {
  useEmit(media);
  const on = media.has(e) && !media.paused;
  const play = () => {
    if (media.has(e)) return media.toggle();
    const pane = app.pane;
    const list = pane.map.has(e.path) ? pane.order.map((p) => pane.map.get(p)) : [e];
    media.start(list.filter((x) => playable(x) && previewKind(x) === 'audio'), e);
  };
  return html`<div class="pv-audio"><${Cover} e=${e} size=${160} />
    <button class="btn" onClick=${play}><${Icon} n=${on ? 'pause' : 'play'} /> ${on ? 'Pause' : 'Play'}</button>
    <audio src=${src} preload="metadata" onLoadedMetadata=${meta}></audio></div>`;
}

/** The thumbnail Windows has for a file we cannot show ourselves. */
function PicturePreview({ e, large, fallback }) {
  const [bad, setBad] = useState(false);
  if (bad) return fallback || html`<div class="pv-state"><${EntryIcon} e=${e} size=${large ? 96 : 72} /><p>No preview for this file type.</p></div>`;
  return html`<div class=${cls('pv-img', large && 'large')}><img src=${thumbUrl(e, large ? 1024 : 640)} alt=${e.name} draggable=${false} onError=${() => setBad(true)} /></div>`;
}

/* ------------------------------------- folders ----------------------------------- */

function FolderPreview({ e }) {
  const st = useLoad(`d|${e.path}|${e.mtime}`, () => get('/api/analyze/size', { path: e.path }));
  const d = st.data;
  return html`<div class="pv-state"><${FolderIcon} size=${84} color=${e.label} name=${e.name} />
    ${st.loading ? html`<p><span class="spin"></span> Measuring…</p>` : d ? html`<p><b>${fmtBytes(d.size)}</b><br />${plural(d.files, 'file')}, ${plural(d.folders, 'folder')}${d.partial ? ' (so far)' : ''}</p>` : null}</div>`;
}

/* ------------------------------------- entry point -------------------------------- */

export function Preview({ e, large = false, onMeta, onUnplayable }) {
  if (e.isDir) return html`<${FolderPreview} e=${e} />`;
  const kind = previewKind(e);
  if (kind === 'image') {
    return large ? html`<${ImageViewer} src=${rawUrl(e.path)} alt=${e.name} onSize=${(w, h) => onMeta && onMeta({ w, h })} />`
      : html`<div class="pv-img"><img src=${e.ext === 'svg' || e.ext === 'ico' ? rawUrl(e.path) : thumbUrl(e, 640)} alt=${e.name} draggable=${false}
          onLoad=${(ev) => e.ext === 'svg' && onMeta && onMeta({ w: ev.currentTarget.naturalWidth, h: ev.currentTarget.naturalHeight })} onError=${(ev) => { ev.currentTarget.style.display = 'none'; }} /></div>`;
  }
  if (kind === 'video' || kind === 'audio') return html`<${MediaPreview} e=${e} kind=${kind} large=${large} onMeta=${onMeta} onUnplayable=${onUnplayable} />`;
  if (kind === 'picture') return html`<${PicturePreview} e=${e} large=${large} />`;
  if (kind === 'pdf') return large ? html`<iframe class="pv-pdf" src=${rawUrl(e.path)} title=${e.name}></iframe>` : html`<${PicturePreview} e=${e} fallback=${html`<div class="pv-state"><${FileIcon} ext="pdf" size=${84} /><p>Press <kbd>Space</kbd> to read this PDF.</p></div>`} />`;
  if (kind === 'archive') return large ? html`<${ArchiveView} e=${e} />` : html`<${ArchivePreview} e=${e} />`;
  if (kind === 'csv') return html`<${CsvPreview} e=${e} large=${large} />`;
  if (kind === 'text' || kind === 'markdown' || kind === 'json') return html`<${TextPreview} e=${e} large=${large} onMeta=${onMeta} />`;
  if (kind === 'probe') return html`<${TextPreview} e=${e} large=${large} onMeta=${onMeta} />`;
  return large && e.size > 0 && e.size < 400 * 1024 * 1024 ? html`<${HexPreview} e=${e} large />`
    : html`<div class="pv-state"><${EntryIcon} e=${e} size=${large ? 96 : 72} /><p>No preview for this file type.</p></div>`;
}
