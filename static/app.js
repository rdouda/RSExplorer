'use strict';

/* -------------------------------------------------------------------------- */
/* helpers                                                                    */
/* -------------------------------------------------------------------------- */

const $ = (id) => document.getElementById(id);
const el = (sel) => document.querySelector(sel);

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

async function api(url, opts) {
  const res = await fetch(url, opts);
  let data = {};
  try { data = await res.json(); } catch (_) { /* ignore */ }
  if (!res.ok) throw new Error(data.error || res.statusText || 'Request failed');
  return data;
}

function postJSON(url, body) {
  return api(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function fmtBytes(n) {
  n = Number(n) || 0;
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB', 'PB'];
  let i = -1;
  do { n /= 1024; i++; } while (n >= 1024 && i < units.length - 1);
  return `${n >= 100 ? n.toFixed(0) : n.toFixed(1)} ${units[i]}`;
}

function plural(n, one, many = `${one}s`) {
  return `${Number(n).toLocaleString()} ${Number(n) === 1 ? one : many}`;
}

function fmtDate(ts) {
  if (!ts) return '—';
  const d = new Date(ts * 1000);
  if (Number.isNaN(d.getTime())) return '—';
  const now = new Date();
  const sameYear = d.getFullYear() === now.getFullYear();
  const date = d.toLocaleDateString(undefined, {
    year: sameYear ? undefined : 'numeric', month: 'short', day: 'numeric',
  });
  const time = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  return `${date} ${time}`;
}

function relTime(ts) {
  if (!ts) return '';
  const diff = Date.now() / 1000 - ts;
  if (diff < 60) return 'now';
  if (diff < 3600) return `${Math.floor(diff / 60)} min ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} h ago`;
  if (diff < 86400 * 30) return `${Math.floor(diff / 86400)} d ago`;
  return new Date(ts * 1000).toLocaleDateString();
}

function parentPath(p) {
  const trimmed = String(p).replace(/[\\/]+$/, '');
  const idx = Math.max(trimmed.lastIndexOf('\\'), trimmed.lastIndexOf('/'));
  if (idx < 0) return p;
  if (idx === 0) return '/';
  let parent = trimmed.slice(0, idx);
  if (/^[a-zA-Z]:$/.test(parent)) parent += '\\';
  return parent || p;
}

/* Extensions are discovered from the index. Each extension gets a stable
   color derived from its name, so new file types are styled automatically. */
function hueFor(text) {
  let h = 0;
  for (const ch of String(text)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h % 360;
}
function extColor(ext) {
  return `hsl(${hueFor(ext || 'file')} 48% 45%)`;
}

function typeLabel(e) {
  if (e.isDir) return 'File folder';
  if (!e.ext) return 'File';
  return `${e.ext.toUpperCase()} file`;
}

function fileIcon(e, large = false) {
  const cls = large ? 'ic lg' : 'ic';
  if (e.isDir) {
    return `<svg class="${cls} folder" viewBox="0 0 20 20" aria-hidden="true"><path d="M2.2 5.3c0-.9.7-1.6 1.6-1.6h3.1c.5 0 .9.2 1.2.6l1.1 1.3h6.1c.9 0 1.6.7 1.6 1.6v7.3c0 .9-.7 1.6-1.6 1.6H3.8c-.9 0-1.6-.7-1.6-1.6V5.3Z"/></svg>`;
  }
  return `<svg class="${cls} file" style="color:${extColor(e.ext)}" viewBox="0 0 20 20" aria-hidden="true">
    <path class="page" d="M5.3 2.3h4.8l4.6 4.6v10.1c0 .8-.6 1.4-1.4 1.4H5.3c-.8 0-1.4-.6-1.4-1.4V3.7c0-.8.6-1.4 1.4-1.4Z"/>
    <path class="fold" d="M10.1 2.3v4.6h4.6"/></svg>`;
}

const svgFolderBig = `<svg class="ic lg folder" viewBox="0 0 20 20" aria-hidden="true"><path d="M2.2 5.3c0-.9.7-1.6 1.6-1.6h3.1c.5 0 .9.2 1.2.6l1.1 1.3h6.1c.9 0 1.6.7 1.6 1.6v7.3c0 .9-.7 1.6-1.6 1.6H3.8c-.9 0-1.6-.7-1.6-1.6V5.3Z"/></svg>`;
const svgDrive = `<svg class="d-ic" viewBox="0 0 20 20" aria-hidden="true"><rect x="2.5" y="5" width="15" height="10" rx="1.8" fill="none" stroke="currentColor" stroke-width="1.4"/><circle cx="14.4" cy="10" r="1.1" fill="currentColor"/><path d="M5 10h5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>`;
const svgFolderSmall = `<svg class="s-ic folder" viewBox="0 0 20 20" aria-hidden="true"><path d="M2.2 5.3c0-.9.7-1.6 1.6-1.6h3.1c.5 0 .9.2 1.2.6l1.1 1.3h6.1c.9 0 1.6.7 1.6 1.6v7.3c0 .9-.7 1.6-1.6 1.6H3.8c-.9 0-1.6-.7-1.6-1.6V5.3Z"/></svg>`;

/* -------------------------------------------------------------------------- */
/* state                                                                      */
/* -------------------------------------------------------------------------- */

const state = {
  view: 'root',                 // root | browse | search | overview
  cwd: null,
  browseData: null,
  searchResults: [],
  searchTotal: 0,
  searchSize: 0,
  searchTook: 0,
  selected: null,
  history: [],
  hIndex: -1,
  sortKey: localStorage.getItem('sortKey') || 'name',
  sortDir: Number(localStorage.getItem('sortDir') || '1') || 1,
  mode: localStorage.getItem('mode') || 'list',
  detailsOpen: localStorage.getItem('details') !== '0',
  filters: { exts: [], kind: 'all', size: '', days: '', scope: '' },
  query: '',
  token: 0,
  drives: [],
  places: [],
  roots: [],
  extensions: [],
  indexStatus: null,
  indexingWas: false,
  pendingSelect: null,
  searchTimer: null,
};

/* -------------------------------------------------------------------------- */
/* startup                                                                    */
/* -------------------------------------------------------------------------- */

async function init() {
  bindEvents();
  applyMode();
  applyDetails();

  try {
    const data = await api('/api/places');
    state.drives = data.drives || [];
    state.places = data.places || [];
  } catch (e) {
    toast(`Could not load drives: ${e.message}`);
  }
  await refreshRoots();
  await refreshExtensions();
  renderSidebar();
  showRoots();
  pollIndexStatus();
  setInterval(pollIndexStatus, 1500);
}

async function refreshRoots() {
  try {
    const data = await api('/api/roots');
    state.roots = data.roots || [];
  } catch (_) { state.roots = []; }
  renderSidebar();
}

async function refreshExtensions() {
  try {
    const data = await api('/api/extensions');
    state.extensions = data.extensions || [];
  } catch (_) { state.extensions = []; }
  renderExtChips();
  renderExtSuggestions();
}

/* -------------------------------------------------------------------------- */
/* sidebar                                                                    */
/* -------------------------------------------------------------------------- */

function isActivePath(candidate) {
  const cur = state.cwd;
  if (!cur || !candidate) return false;
  const a = cur.toLowerCase().replace(/[\\/]+$/, '');
  const b = candidate.toLowerCase().replace(/[\\/]+$/, '');
  return a === b;
}

function driveSideHTML(d) {
  const used = Math.max(0, d.total - d.free);
  const pct = d.total ? Math.min(100, (used / d.total) * 100) : 0;
  const active = isActivePath(d.mount) ? ' active' : '';
  return `<button class="side-item${active}" data-path="${esc(d.mount)}" title="${esc(d.mount)}">
    <span class="s-ic">${svgDrive.replace('class="d-ic"', 'class="s-ic"')}</span>
    <span class="s-body">
      <span class="s-name">${esc(d.mount)}</span>
      <span class="s-meta">${esc(d.kind || 'Disk')} · ${fmtBytes(d.free)} free</span>
      <span class="drive-bar"><i style="width:${pct.toFixed(1)}%"></i></span>
    </span>
  </button>`;
}

function quickSideHTML(p) {
  const active = isActivePath(p.path) ? ' active' : '';
  return `<button class="side-item${active}" data-path="${esc(p.path)}" title="${esc(p.path)}">
    <span class="s-ic">${svgFolderSmall}</span>
    <span class="s-body"><span class="s-name">${esc(p.name)}</span></span>
  </button>`;
}

function rootSideHTML(r) {
  const active = isActivePath(r.path) ? ' active' : '';
  const name = r.path.split(/[\\/]/).filter(Boolean).pop() || r.path;
  return `<button class="side-item${active}" data-path="${esc(r.path)}" title="${esc(r.path)}">
    <span class="s-ic">${svgFolderSmall}</span>
    <span class="s-body">
      <span class="s-name">${esc(name)}</span>
      <span class="s-meta">${r.fileCount.toLocaleString()} files · ${fmtBytes(r.totalSize)}</span>
    </span>
    <span class="s-remove" data-remove-root="${esc(r.path)}" title="Remove from index">&#215;</span>
  </button>`;
}

function renderSidebar() {
  $('driveList').innerHTML = state.drives.map(driveSideHTML).join('') ||
    '<p class="muted" style="padding:0 8px">No drives detected</p>';
  $('quickList').innerHTML = state.places.map(quickSideHTML).join('');
  $('rootsList').innerHTML = state.roots.map(rootSideHTML).join('') ||
    '<p class="muted" style="padding:0 8px;font-size:11.5px">Nothing indexed yet</p>';
  $('navOverview').classList.toggle('active', state.view === 'overview');
}

/* -------------------------------------------------------------------------- */
/* navigation                                                                 */
/* -------------------------------------------------------------------------- */

function pushHistory(path) {
  state.history = state.history.slice(0, state.hIndex + 1);
  state.history.push(path);
  state.hIndex = state.history.length - 1;
}

async function navigate(path, push = true) {
  if (!path) return showRoots();
  try {
    const data = await api(`/api/browse?path=${encodeURIComponent(path)}`);
    state.view = 'browse';
    state.cwd = data.path;
    state.browseData = data;
    state.selected = null;
    if (push) pushHistory(data.path);
    leaveSearchMode();
    renderAll();
    renderDetailsEmpty();
    if (state.pendingSelect) {
      const found = data.entries.find((x) => x.path === state.pendingSelect);
      if (found) selectEntry(found, false);
      state.pendingSelect = null;
    }
  } catch (e) {
    toast(e.message);
  }
}

function showRoots() {
  state.view = 'root';
  state.cwd = null;
  state.selected = null;
  leaveSearchMode();
  renderAll();
  renderDetailsEmpty();
}

function goBack() {
  if (state.hIndex > 0) {
    state.hIndex -= 1;
    navigate(state.history[state.hIndex], false);
  } else if (state.hIndex === 0) {
    state.hIndex = -1;
    showRoots();
  }
}

function goForward() {
  if (state.hIndex + 1 < state.history.length) {
    state.hIndex += 1;
    navigate(state.history[state.hIndex], false);
  }
}

function goUp() {
  if (state.view === 'browse' && state.browseData) {
    if (state.browseData.parent) navigate(state.browseData.parent);
    else showRoots();
  } else if (state.view === 'search' && state.cwd) {
    navigate(state.cwd);
  }
}

function canGoUp() {
  return state.view === 'browse' || (state.view === 'search' && !!state.cwd);
}

/* -------------------------------------------------------------------------- */
/* rendering                                                                  */
/* -------------------------------------------------------------------------- */

function renderAll() {
  renderSidebar();
  renderHeader();
  renderBody();
  updateStatus();
}

function renderHeader() {
  const title = $('viewTitle');
  const sub = $('viewSub');
  $('sortSelect').value = state.sortKey === 'date' ? 'date' : state.sortKey;
  $('btnSortDir').innerHTML = state.sortDir > 0 ? '&#8593;' : '&#8595;';

  if (state.view === 'browse' && state.browseData) {
    const b = state.browseData;
    title.textContent = b.name || b.path;
    const parts = [plural(b.folders, 'folder'), plural(b.files, 'file')];
    if (b.files) parts.push(fmtBytes(b.totalSize));
    if (!b.indexed) parts.push('not indexed');
    sub.textContent = parts.join(' · ');
    renderCrumbs(b.path);
  } else if (state.view === 'search') {
    if (state.query) {
      title.textContent = `Search: “${state.query}”`;
    } else if (state.filters.exts.length) {
      const list = state.filters.exts.map((e) => `.${e}`).join(', ');
      title.textContent = state.filters.exts.length === 1 ? `Extension: ${list}` : `Extensions: ${list}`;
    } else {
      title.textContent = 'All indexed files';
    }
    const parts = [plural(state.searchTotal, 'result')];
    if (state.searchSize) parts.push(fmtBytes(state.searchSize));
    parts.push(`${state.searchTook} ms`);
    sub.textContent = parts.join(' · ');
    renderSearchCrumb();
  } else if (state.view === 'overview') {
    title.textContent = 'Overview';
    sub.textContent = 'Index summary and statistics';
    renderCrumbs(null);
  } else {
    title.textContent = 'This PC';
    sub.textContent = state.drives.length ? plural(state.drives.length, 'drive') : '';
    renderCrumbs(null);
  }

  $('filtersBar').hidden = state.view !== 'search';
  if (state.view === 'browse' || state.view === 'search') renderScopeOptions();
  $('btnBack').disabled = state.hIndex < 0;
  $('btnForward').disabled = state.hIndex + 1 >= state.history.length;
  $('btnUp').disabled = !canGoUp();
  $('btnListView').classList.toggle('active', state.mode === 'list');
  $('btnGridView').classList.toggle('active', state.mode === 'grid');
  $('btnFilters').classList.toggle('active', state.view === 'search');
  $('navOverview').classList.toggle('active', state.view === 'overview');
}

function renderCrumbs(path) {
  const bar = $('pathbar');
  if (!path) {
    bar.innerHTML = `<span class="crumb current">This PC</span>`;
    return;
  }
  const isWin = /^[a-zA-Z]:/.test(path);
  const parts = path.split(/[\\/]+/).filter(Boolean);
  const segs = [];
  let acc = '';
  if (isWin) {
    parts.forEach((p, i) => {
      acc = i === 0 ? `${p}\\` : `${acc.replace(/\\$/, '')}\\${p}`;
      segs.push({ label: p, path: acc });
    });
  } else if (path.startsWith('/')) {
    segs.push({ label: '/', path: '/' });
    acc = '';
    parts.forEach((p) => {
      acc = `${acc}/${p}`;
      segs.push({ label: p, path: acc });
    });
  } else {
    acc = path;
    segs.push({ label: path, path });
  }

  let html = `<button class="crumb" data-nav="">This PC</button>`;
  segs.forEach((s, i) => {
    const current = i === segs.length - 1 ? ' current' : '';
    html += `<span class="crumb-sep">›</span><button class="crumb${current}" data-nav="${esc(s.path)}" title="${esc(s.path)}">${esc(s.label)}</button>`;
  });
  bar.innerHTML = html;
  bar.scrollLeft = bar.scrollWidth;
}

function renderSearchCrumb() {
  const where = state.filters.scope || 'all indexed locations';
  $('pathbar').innerHTML = `<span class="crumb">This PC</span><span class="crumb-sep">›</span><span class="crumb current">Search · ${esc(where)}</span>`;
}

function renderBody() {
  if (state.view === 'root') {
    renderRootsView();
  } else if (state.view === 'overview') {
    // rendered by showOverview
  } else {
    renderListArea();
  }
}

function renderRootsView() {
  const cards = state.drives.map((d) => {
    const used = Math.max(0, d.total - d.free);
    const pct = d.total ? Math.min(100, (used / d.total) * 100) : 0;
    const label = d.name && d.name !== d.mount ? `${d.name} · ` : '';
    return `<button class="drive-card" data-path="${esc(d.mount)}">
      <span class="d-top">${svgDrive}
        <span><span class="d-name">${esc(d.mount)}</span><span class="d-meta">${esc(label)}${esc(d.kind || 'Disk')}${d.fs ? ` · ${esc(d.fs)}` : ''}</span></span>
      </span>
      <span class="drive-bar"><i class="${pct > 90 ? 'high' : ''}" style="width:${pct.toFixed(1)}%"></i></span>
      <span class="d-usage">${fmtBytes(d.free)} free of ${fmtBytes(d.total)}</span>
    </button>`;
  }).join('');

  const roots = state.roots.map((r) => {
    const name = r.path.split(/[\\/]/).filter(Boolean).pop() || r.path;
    return `<button class="rootcard" data-path="${esc(r.path)}" title="${esc(r.path)}">
      ${svgFolderSmall}
      <span class="s-body">
        <span class="s-name">${esc(name)}</span>
        <span class="s-meta">${r.fileCount.toLocaleString()} files · ${fmtBytes(r.totalSize)}</span>
      </span>
    </button>`;
  }).join('');

  $('listWrap').innerHTML = `<div class="overview">
    <div class="panel">
      <h2>Devices and drives</h2>
      <div class="drive-grid">${cards || '<p class="muted">No drives detected.</p>'}</div>
    </div>
    <div class="panel">
      <h2>Indexed locations</h2>
      ${roots ? `<div class="rootcards">${roots}</div>` : `<p class="muted" style="margin:0">No folders are indexed yet. Use “Index folder” in the top bar to build the local search index.</p>`}
    </div>
  </div>`;
}

function sortedBrowse(list) {
  const dir = state.sortDir;
  const arr = [...list];
  arr.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    let r = 0;
    switch (state.sortKey) {
      case 'size': r = a.size - b.size; break;
      case 'date': r = a.mtime - b.mtime; break;
      case 'type': r = typeLabel(a).localeCompare(typeLabel(b)); break;
      default: r = a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
    }
    return r * dir;
  });
  return arr;
}

function renderListArea() {
  let list;
  let withLocation = false;
  if (state.view === 'search') {
    list = state.searchResults;
    withLocation = true;
  } else if (state.view === 'browse' && state.browseData) {
    list = sortedBrowse(state.browseData.entries);
  } else {
    list = [];
  }

  if (!list.length) {
    if (state.view === 'search') {
      $('listWrap').innerHTML = emptyHTML(
        'No matches',
        'Nothing in the index matches the current query and filters. Try a different term, extension, or scope.',
      );
    } else if (state.browseData && !state.browseData.indexed) {
      $('listWrap').innerHTML = emptyHTML(
        'This folder is empty',
        'The folder exists on disk but has no items. Indexing it enables search and statistics.',
        state.browseData.path,
      );
    } else {
      $('listWrap').innerHTML = emptyHTML('This folder is empty', 'There are no files or folders here.');
    }
    return;
  }

  if (state.mode === 'grid') {
    $('listWrap').innerHTML = `<div class="grid">${list.map(cardHTML).join('')}</div>`;
  } else {
    $('listWrap').innerHTML = tableHTML(list, withLocation);
  }
}

function emptyHTML(title, text, path) {
  const indexBtn = path
    ? `<button class="btn" data-act="index-folder" data-path="${esc(path)}">Index this folder</button>`
    : '';
  return `<div class="empty">
    <svg class="big" viewBox="0 0 20 20" aria-hidden="true"><path d="M2.2 5.3c0-.9.7-1.6 1.6-1.6h3.1c.5 0 .9.2 1.2.6l1.1 1.3h6.1c.9 0 1.6.7 1.6 1.6v7.3c0 .9-.7 1.6-1.6 1.6H3.8c-.9 0-1.6-.7-1.6-1.6V5.3Z" fill="none" stroke="currentColor" stroke-width="1.2"/></svg>
    <h2>${esc(title)}</h2><p>${esc(text)}</p>${indexBtn}
  </div>`;
}

function tableHTML(list, withLocation) {
  const cols = [
    { key: 'name', label: 'Name', cls: 'name' },
    { key: 'size', label: 'Size', cls: 'size' },
    { key: 'date', label: 'Date modified', cls: 'date' },
    { key: 'type', label: 'Type', cls: 'type' },
  ];
  if (withLocation) cols.push({ key: null, label: 'Location', cls: 'loc' });

  const head = cols.map((c) => {
    if (!c.key) return `<div class="th ${c.cls}">${c.label}</div>`;
    const sorted = state.sortKey === c.key;
    return `<button class="th ${c.cls}${sorted ? ' sorted' : ''}" data-sort="${c.key}">${c.label}${sorted ? ` <span>${state.sortDir > 0 ? '↑' : '↓'}</span>` : ''}</button>`;
  }).join('');

  const rows = list.map((e) => rowHTML(e, withLocation)).join('');
  return `<div class="filelist${withLocation ? ' with-location' : ''}">
    <div class="thead">${head}</div>${rows}
  </div>`;
}

function rowHTML(e, withLocation) {
  const sel = state.selected === e.path ? ' selected' : '';
  const parent = parentPath(e.path);
  return `<div class="row${sel}" data-path="${esc(e.path)}" data-dir="${e.isDir ? 1 : 0}" title="${esc(e.path)}">
    <div class="cell name">${fileIcon(e)}<span>${esc(e.name)}</span></div>
    <div class="cell size">${e.isDir ? '—' : fmtBytes(e.size)}</div>
    <div class="cell date">${fmtDate(e.mtime)}</div>
    <div class="cell type">${typeLabel(e)}</div>
    ${withLocation ? `<div class="cell loc">${esc(parent)}</div>` : ''}
  </div>`;
}

function cardHTML(e) {
  const sel = state.selected === e.path ? ' selected' : '';
  return `<div class="file-card${sel}" data-path="${esc(e.path)}" data-dir="${e.isDir ? 1 : 0}" title="${esc(e.path)}">
    ${fileIcon(e, true)}
    <div class="card-name">${esc(e.name)}</div>
    <div class="card-meta">${e.isDir ? 'Folder' : fmtBytes(e.size)}</div>
  </div>`;
}

/* -------------------------------------------------------------------------- */
/* selection and details                                                      */
/* -------------------------------------------------------------------------- */

function currentEntry(path) {
  const pool = state.view === 'search' ? state.searchResults : (state.browseData ? state.browseData.entries : []);
  return pool.find((e) => e.path === path);
}

function selectEntry(entry, scroll = true) {
  state.selected = entry.path;
  const wrap = $('listWrap');
  wrap.querySelectorAll('.selected').forEach((n) => n.classList.remove('selected'));
  const node = [...wrap.querySelectorAll('[data-path]')].find((n) => n.dataset.path === entry.path);
  if (node) {
    node.classList.add('selected');
    if (scroll) node.scrollIntoView({ block: 'nearest' });
  }
  showDetails(entry);
  updateStatus();
}

function detailsActions(e) {
  const open = `<button class="btn btn-sm" data-act="open" data-path="${esc(e.path)}" data-dir="${e.isDir ? 1 : 0}">Open</button>`;
  const reveal = `<button class="btn btn-sm" data-act="reveal" data-path="${esc(e.path)}">Show in Explorer</button>`;
  const copy = `<button class="btn btn-sm" data-act="copy" data-path="${esc(e.path)}">Copy path</button>`;
  const raw = e.isDir ? '' : `<a class="btn btn-sm" href="/api/file/raw?path=${encodeURIComponent(e.path)}" target="_blank" rel="noopener">Open preview</a>
    <a class="btn btn-sm" href="/api/file/raw?path=${encodeURIComponent(e.path)}&amp;download=1">Download</a>`;
  return `${open}${reveal}${copy}${raw}`;
}

function metaRowsHTML(e) {
  return `<div class="meta-row"><span class="mk">Type</span><span class="mv">${typeLabel(e)}</span></div>
    <div class="meta-row"><span class="mk">Size</span><span class="mv">${e.isDir ? '—' : fmtBytes(e.size)}</span></div>
    <div class="meta-row"><span class="mk">Modified</span><span class="mv">${fmtDate(e.mtime)}</span></div>`;
}

async function showDetails(entry) {
  const body = $('detailsBody');
  state.selected = entry.path;

  body.innerHTML = `
    <div class="d-head">
      <div class="d-title">${esc(entry.name)}</div>
      <div class="d-sub">${typeLabel(entry)}${entry.isDir ? '' : ` · ${fmtBytes(entry.size)}`}</div>
    </div>
    <div class="preview" id="previewBox"><div class="preview-none">Loading preview…</div></div>
    <div class="d-section" id="detailMeta">${metaRowsHTML(entry)}</div>
    <div class="d-section">
      <h3>Location</h3>
      <div class="pathbox">${esc(entry.path)}</div>
      <div class="d-actions" style="margin-top:10px">${detailsActions(entry)}</div>
    </div>
    <div class="d-section" id="detailExtra"></div>`;

  if (entry.isDir) {
    const preview = $('previewBox');
    if (preview) preview.innerHTML = `<div class="preview-none">${svgFolderBig}</div>`;
    await showFolderExtra(entry);
    return;
  }

  try {
    const meta = await api(`/api/file/meta?path=${encodeURIComponent(entry.path)}`);
    if (state.selected !== entry.path) return;
    const mime = meta.mime || '';
    await renderPreview(entry, mime);
  } catch (e) {
    const preview = $('previewBox');
    if (preview && state.selected === entry.path) {
      preview.innerHTML = `<div class="preview-none">Preview unavailable</div>`;
    }
  }
}

function renderDetailsEmpty() {
  state.selected = null;
  $('detailsBody').innerHTML = `<div class="details-empty">
    <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M5.3 2.3h4.8l4.6 4.6v10.1c0 .8-.6 1.4-1.4 1.4H5.3c-.8 0-1.4-.6-1.4-1.4V3.7c0-.8.6-1.4 1.4-1.4Z" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M10.1 2.3v4.6h4.6" fill="none" stroke="currentColor" stroke-width="1.2"/></svg>
    <p>Select a file to preview it and see details.</p>
  </div>`;
}

async function renderPreview(entry, mime) {
  const box = $('previewBox');
  if (!box) return;
  const raw = `/api/file/raw?path=${encodeURIComponent(entry.path)}`;

  if (mime.startsWith('image/')) {
    box.innerHTML = `<img src="${raw}" alt="${esc(entry.name)}">`;
    return;
  }
  if (mime.startsWith('video/')) {
    box.innerHTML = `<video controls preload="metadata" src="${raw}"></video>`;
    return;
  }
  if (mime.startsWith('audio/')) {
    box.innerHTML = `<audio controls preload="metadata" src="${raw}"></audio>`;
    return;
  }
  if (mime === 'application/pdf') {
    box.innerHTML = `<iframe src="${raw}" title="PDF preview"></iframe>`;
    return;
  }

  // Everything else is probed as text — no hardcoded extension list.
  try {
    const data = await api(`/api/file/text?path=${encodeURIComponent(entry.path)}`);
    if (state.selected !== entry.path) return;
    if (!data.isText) {
      box.innerHTML = `<div class="preview-none">No inline preview for this file type.</div>`;
      return;
    }
    box.innerHTML = `<pre>${esc(data.content)}</pre>${data.truncated ? '<div class="trunc">Preview truncated to 2 MB.</div>' : ''}`;
  } catch (_) {
    box.innerHTML = `<div class="preview-none">Preview unavailable</div>`;
  }
}

async function showFolderExtra(entry) {
  const extra = $('detailExtra');
  if (!extra) return;
  if (!isIndexedPath(entry.path)) {
    extra.innerHTML = `<h3>Folder summary</h3><p class="muted" style="margin:0;font-size:12px;line-height:1.5">This folder is not indexed. Index it to see totals and extension statistics.</p>
      <div class="d-actions" style="margin-top:10px"><button class="btn btn-sm" data-act="index-folder" data-path="${esc(entry.path)}">Index this folder</button></div>`;
    return;
  }
  try {
    const s = await api(`/api/stats?scope=${encodeURIComponent(entry.path)}`);
    if (state.selected !== entry.path) return;
    const exts = (s.extensions || []).slice(0, 8).map((x) =>
      `<span class="chip" style="--c:${extColor(x.ext)}"><span class="dot"></span>${esc(x.ext)}<span class="count">${x.count}</span></span>`
    ).join('');
    extra.innerHTML = `<h3>Folder summary</h3>
      <div class="statline"><span>Files</span><span>${Number(s.files).toLocaleString()}</span></div>
      <div class="statline"><span>Subfolders</span><span>${Number(s.folders).toLocaleString()}</span></div>
      <div class="statline"><span>Total size</span><span>${fmtBytes(s.totalSize)}</span></div>
      ${exts ? `<div class="ext-mini">${exts}</div>` : ''}`;
  } catch (_) { /* ignore */ }
}

function isIndexedPath(path) {
  if (!path) return false;
  const p = path.toLowerCase();
  return state.roots.some((r) => {
    const base = r.path.toLowerCase().replace(/[\\/]+$/, '');
    return p === base || p.startsWith(`${base}\\`) || p.startsWith(`${base}/`);
  });
}

/* -------------------------------------------------------------------------- */
/* status bar                                                                 */
/* -------------------------------------------------------------------------- */

function updateStatus() {
  const left = $('statusLeft');
  const right = $('statusRight');

  if (state.view === 'search') {
    left.textContent = `${plural(state.searchTotal, 'result')} · ${fmtBytes(state.searchSize)}`;
  } else if (state.view === 'browse' && state.browseData) {
    const b = state.browseData;
    left.textContent = `${plural(b.folders, 'folder')} · ${plural(b.files, 'file')}${b.files ? ` · ${fmtBytes(b.totalSize)}` : ''}`;
  } else if (state.view === 'root') {
    left.textContent = `${plural(state.drives.length, 'drive')} · ${plural(state.roots.length, 'indexed location')}`;
  } else {
    left.textContent = '';
  }
  if (state.selected) {
    left.textContent += `  ·  ${state.selected}`;
  }

  const st = state.indexStatus;
  if (st && st.running) {
    right.innerHTML = `<span class="spin">◌</span> Indexing ${esc(st.root)} — ${Number(st.scanned).toLocaleString()} scanned, ${Number(st.added).toLocaleString()} files`;
  } else {
    const files = state.roots.reduce((n, r) => n + r.fileCount, 0);
    const size = state.roots.reduce((n, r) => n + r.totalSize, 0);
    right.textContent = state.roots.length
      ? `${plural(files, 'file')} indexed · ${fmtBytes(size)} · SQLite`
      : 'Not indexed · SQLite';
  }
}

/* -------------------------------------------------------------------------- */
/* misc ui                                                                    */
/* -------------------------------------------------------------------------- */

function applyMode() {
  $('btnListView').classList.toggle('active', state.mode === 'list');
  $('btnGridView').classList.toggle('active', state.mode === 'grid');
}

function applyDetails() {
  $('app').classList.toggle('details-hidden', !state.detailsOpen);
}

function setSort(key, toggle = true) {
  if (state.sortKey === key && toggle) {
    state.sortDir = -state.sortDir;
  } else {
    state.sortKey = key;
    state.sortDir = key === 'name' || key === 'type' ? 1 : -1;
  }
  localStorage.setItem('sortKey', state.sortKey);
  localStorage.setItem('sortDir', String(state.sortDir));
  if (state.view === 'search') {
    runSearch();
  } else {
    renderHeader();
    renderListArea();
  }
}

let toastTimer = null;
function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 3200);
}

function hideContextMenu() {
  $('contextMenu').hidden = true;
}

/* -------------------------------------------------------------------------- */
/* search                                                                     */
/* -------------------------------------------------------------------------- */

function hasFilters() {
  const f = state.filters;
  return !!(f.exts.length || f.kind !== 'all' || f.size || f.days || f.scope);
}

function resetFiltersState() {
  state.filters = { exts: [], kind: 'all', size: '', days: '', scope: '' };
  if ($('filterKind')) $('filterKind').value = 'all';
  if ($('filterSize')) $('filterSize').value = '';
  if ($('filterDate')) $('filterDate').value = '';
  if ($('filterScope')) $('filterScope').value = '';
  renderExtChips();
}

function leaveSearchMode() {
  if (state.searchTimer) clearTimeout(state.searchTimer);
  const input = $('searchInput');
  if (input && input.value) input.value = '';
  state.query = '';
  if (hasFilters()) resetFiltersState();
}

function exitSearch() {
  state.selected = null;
  state.view = state.cwd ? 'browse' : 'root';
  renderAll();
  renderDetailsEmpty();
}

function normalizeExt(v) {
  return String(v).trim().replace(/^\.+/, '').toLowerCase();
}

function renderExtChips() {
  const row = $('extChips');
  if (!row) return;
  const top = state.extensions.slice(0, 12);
  const extras = state.filters.exts.filter((e) => !top.some((x) => x.ext === e));
  const chip = (ext, count, custom) => {
    const active = state.filters.exts.includes(ext);
    return `<button class="chip${active ? ' active' : ''}" data-ext="${esc(ext)}" style="--c:${extColor(ext)}">
      <span class="dot"></span>${esc(ext)}<span class="count">${custom ? 'custom' : Number(count).toLocaleString()}</span>
    </button>`;
  };
  row.innerHTML =
    top.map((x) => chip(x.ext, x.count, false)).join('') +
    extras.map((e) => {
      const known = state.extensions.find((x) => x.ext === e);
      return chip(e, known ? known.count : 0, !known);
    }).join('');
}

function renderExtSuggestions() {
  const dl = $('extSuggestions');
  if (!dl) return;
  dl.innerHTML = state.extensions.map((x) => `<option value="${esc(x.ext)}"></option>`).join('');
}

function renderScopeOptions() {
  const sel = $('filterScope');
  if (!sel) return;
  const current = state.filters.scope;
  const opts = ['<option value="">All indexed locations</option>'];
  if (state.cwd) {
    opts.push(`<option value="${esc(state.cwd)}">Current folder</option>`);
  }
  sel.innerHTML = opts.join('');
  const valid = !current || (state.cwd && current === state.cwd);
  sel.value = valid ? current : '';
  if (!valid) state.filters.scope = '';
}

function sizeRange(key) {
  const MB = 1024 * 1024;
  switch (key) {
    case 'tiny': return { max: MB - 1 };
    case 'small': return { min: MB, max: 10 * MB - 1 };
    case 'medium': return { min: 10 * MB, max: 100 * MB - 1 };
    case 'large': return { min: 100 * MB, max: 1024 * MB - 1 };
    case 'huge': return { min: 1024 * MB };
    default: return {};
  }
}

function sortParam(key) {
  switch (key) {
    case 'date': return 'mtime';
    case 'size': return 'size';
    case 'type': return 'ext';
    default: return 'name';
  }
}

/* Accepts shorthand in the search box: "*.png", ".png" or "ext:png,jpg". */
function parseQuery(raw) {
  let text = String(raw);
  const exts = [];
  const onlyExt = text.trim().match(/^(?:\*\.|\.|\*)([a-z0-9._+-]{1,24})$/i);
  if (onlyExt) {
    return { q: '', exts: [normalizeExt(onlyExt[1])] };
  }
  text = text.replace(/(?:^|\s)ext:([a-z0-9._+-]{1,24}(?:,[a-z0-9._+-]{1,24})*)/gi, (_, list) => {
    list.split(',').forEach((x) => { const e = normalizeExt(x); if (e) exts.push(e); });
    return ' ';
  });
  return { q: text.trim(), exts };
}

async function runSearch() {
  const token = ++state.token;
  const input = $('searchInput');
  const query = input ? input.value.trim() : '';
  state.query = query;
  const parsed = parseQuery(query);

  const p = new URLSearchParams();
  if (parsed.q) p.set('q', parsed.q);
  const f = state.filters;
  const exts = [...new Set([...f.exts, ...parsed.exts])];
  if (exts.length) p.set('ext', exts.join(','));
  if (f.kind !== 'all') p.set('kind', f.kind);
  const range = sizeRange(f.size);
  if (range.min) p.set('minSize', String(range.min));
  if (range.max) p.set('maxSize', String(range.max));
  if (f.days) p.set('days', f.days);
  if (f.scope) p.set('scope', f.scope);
  p.set('sort', sortParam(state.sortKey));
  p.set('dir', state.sortDir > 0 ? 'asc' : 'desc');
  p.set('limit', '500');

  try {
    const data = await api(`/api/search?${p.toString()}`);
    if (token !== state.token) return;
    state.view = 'search';
    state.searchResults = data.entries || [];
    state.searchTotal = data.total || 0;
    state.searchSize = data.totalSize || 0;
    state.searchTook = data.tookMs || 0;
    state.selected = null;
    renderAll();
    renderDetailsEmpty();
  } catch (e) {
    toast(e.message);
  }
}

function onFilterChanged() {
  renderExtChips();
  runSearch();
}

function addCustomExt() {
  const input = $('customExt');
  if (!input) return;
  const ext = normalizeExt(input.value);
  if (!ext) return;
  if (!/^[a-z0-9._+-]{1,24}$/.test(ext)) {
    toast('Invalid extension');
    return;
  }
  if (!state.filters.exts.includes(ext)) state.filters.exts.push(ext);
  input.value = '';
  renderExtChips();
  runSearch();
}

function toggleExt(ext) {
  const i = state.filters.exts.indexOf(ext);
  if (i >= 0) state.filters.exts.splice(i, 1);
  else state.filters.exts.push(ext);
  renderExtChips();
  runSearch();
}

/* -------------------------------------------------------------------------- */
/* overview                                                                   */
/* -------------------------------------------------------------------------- */

async function showOverview() {
  state.view = 'overview';
  state.selected = null;
  leaveSearchMode();
  renderHeader();
  renderSidebar();
  renderDetailsEmpty();
  $('listWrap').innerHTML = '<div class="empty"><p>Loading statistics…</p></div>';

  try {
    const s = await api('/api/stats');
    if (state.view !== 'overview') return;
    if (!s.files && !s.folders) {
      $('listWrap').innerHTML = `<div class="overview">
        <div class="empty">
          <svg class="big" viewBox="0 0 20 20" aria-hidden="true"><path d="M3 3h14v14H3z" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M6 13V8m4 5V6m4 7v-3" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>
          <h2>Nothing indexed yet</h2>
          <p>Index one or more folders to see totals, extension breakdowns, largest files and recent changes.</p>
          <button class="btn btn-primary" data-act="index-dialog">Index a folder</button>
        </div>
      </div>`;
      return;
    }

    const maxCount = Math.max(1, ...(s.extensions || []).map((x) => x.count));
    const extRows = (s.extensions || []).map((x) => `
      <div class="ext-row" data-ext="${esc(x.ext)}" title="Filter by .${esc(x.ext)}">
        <span class="ext-name"><span class="dot" style="--c:${extColor(x.ext)}"></span>${esc(x.ext)}</span>
        <span class="ext-bar"><i style="width:${((x.count / maxCount) * 100).toFixed(1)}%;--c:${extColor(x.ext)}"></i></span>
        <span class="ext-count">${Number(x.count).toLocaleString()}</span>
        <span class="ext-size">${fmtBytes(x.size)}</span>
      </div>`).join('');

    const listItems = (arr) => arr.map((e) => `
      <button class="mini-item" data-file="${esc(e.path)}">
        ${fileIcon(e)}
        <span class="n">${esc(e.name)}</span>
        <span class="m">${fmtBytes(e.size)}</span>
      </button>`).join('') || '<p class="muted" style="margin:0">Nothing here.</p>';

    $('listWrap').innerHTML = `<div class="overview">
      <div class="summary">
        <div class="card"><div class="k">Files</div><div class="v">${Number(s.files).toLocaleString()}</div></div>
        <div class="card"><div class="k">Folders</div><div class="v">${Number(s.folders).toLocaleString()}</div></div>
        <div class="card"><div class="k">Total size</div><div class="v">${fmtBytes(s.totalSize)}</div></div>
        <div class="card"><div class="k">Indexed locations</div><div class="v">${state.roots.length}</div></div>
      </div>
      <div class="panel">
        <h2>Extensions in the index</h2>
        ${extRows || '<p class="muted" style="margin:0">No extensions found yet.</p>'}
      </div>
      <div class="two-col">
        <div class="panel">
          <h2>Largest files</h2>
          ${listItems(s.largest || [])}
        </div>
        <div class="panel">
          <h2>Recently modified</h2>
          ${listItems(s.recent || [])}
        </div>
      </div>
    </div>`;
  } catch (e) {
    toast(e.message);
  }
}

async function openLocation(path) {
  state.pendingSelect = path;
  await navigate(parentPath(path));
}

/* -------------------------------------------------------------------------- */
/* file actions                                                               */
/* -------------------------------------------------------------------------- */

async function openEntry(entry) {
  if (!entry) return;
  if (entry.isDir) {
    navigate(entry.path);
    return;
  }
  try {
    await postJSON('/api/open', { path: entry.path });
  } catch (e) {
    toast(e.message);
  }
}

async function revealPath(path) {
  try {
    await postJSON('/api/reveal', { path });
  } catch (e) {
    toast(e.message);
  }
}

async function copyPath(path) {
  try {
    await navigator.clipboard.writeText(path);
    toast('Path copied to clipboard');
  } catch (_) {
    toast('Could not access the clipboard');
  }
}

function filterByExt(ext) {
  state.filters = { exts: [ext], kind: 'all', size: '', days: '', scope: '' };
  state.query = '';
  $('searchInput').value = '';
  renderExtChips();
  runSearch();
}

/* -------------------------------------------------------------------------- */
/* indexing                                                                   */
/* -------------------------------------------------------------------------- */

function openIndexDialog(path) {
  const input = $('indexPath');
  input.value = path || state.cwd || (state.drives[0] ? state.drives[0].mount : '');
  const suggestions = [
    ...state.drives.map((d) => ({ label: d.mount, path: d.mount })),
    ...state.places.map((p) => ({ label: p.name, path: p.path })),
    ...state.roots.map((r) => ({ label: r.path, path: r.path })),
  ];
  const seen = new Set();
  $('indexSuggest').innerHTML = suggestions.filter((s) => {
    if (seen.has(s.path)) return false;
    seen.add(s.path);
    return true;
  }).map((s) => `<button type="button" class="chip" data-suggest="${esc(s.path)}">${esc(s.label)}</button>`).join('');
  $('indexDialog').showModal();
}

async function startIndex(path) {
  try {
    const res = await postJSON('/api/index', { path });
    state.indexingWas = true;
    toast(`Indexing ${res.root}…`);
    await pollIndexStatus();
  } catch (e) {
    toast(e.message);
  }
}

async function removeRoot(path) {
  if (!confirm(`Remove “${path}” and its files from the index?`)) return;
  try {
    await postJSON('/api/index/remove', { path });
    toast('Removed from index');
    await refreshRoots();
    await refreshExtensions();
    if (state.view === 'search') runSearch();
    else if (state.view === 'browse' && state.cwd) navigate(state.cwd, false);
    else if (state.view === 'overview') showOverview();
  } catch (e) {
    toast(e.message);
  }
}

async function pollIndexStatus() {
  try {
    const st = await api('/api/index/status');
    state.indexStatus = st;
    if (st.running) {
      state.indexingWas = true;
    } else if (state.indexingWas) {
      state.indexingWas = false;
      if (st.error) {
        toast(`Index failed: ${st.error}`);
      } else {
        toast(`Index updated — ${Number(st.added).toLocaleString()} files`);
      }
      await refreshRoots();
      await refreshExtensions();
      if (state.view === 'search') runSearch();
      else if (state.view === 'browse' && state.cwd) navigate(state.cwd, false);
      else if (state.view === 'overview') showOverview();
    }
    updateStatus();
  } catch (_) { /* server not ready yet */ }
}

/* -------------------------------------------------------------------------- */
/* context menu                                                               */
/* -------------------------------------------------------------------------- */

function showContextMenu(x, y, entry) {
  const menu = $('contextMenu');
  menu.innerHTML = `
    <button data-act="open" data-path="${esc(entry.path)}" data-dir="${entry.isDir ? 1 : 0}">Open</button>
    <button data-act="reveal" data-path="${esc(entry.path)}">Show in Explorer</button>
    <button data-act="copy" data-path="${esc(entry.path)}">Copy path</button>
    ${entry.isDir ? '' : `<hr><a href="/api/file/raw?path=${encodeURIComponent(entry.path)}&amp;download=1">Download</a>`}`;
  menu.hidden = false;
  const rect = menu.getBoundingClientRect();
  menu.style.left = `${Math.min(x, window.innerWidth - rect.width - 8)}px`;
  menu.style.top = `${Math.min(y, window.innerHeight - rect.height - 8)}px`;
}

async function handleAction(act, path, isDir) {
  if (act === 'open') {
    if (isDir) navigate(path);
    else await openEntry({ path, isDir: false });
  } else if (act === 'reveal') {
    await revealPath(path);
  } else if (act === 'copy') {
    await copyPath(path);
  } else if (act === 'index-folder') {
    openIndexDialog(path);
  } else if (act === 'index-dialog') {
    openIndexDialog();
  }
}

/* -------------------------------------------------------------------------- */
/* events                                                                     */
/* -------------------------------------------------------------------------- */

function bindEvents() {
  $('btnHome').addEventListener('click', () => {
    state.history = [];
    state.hIndex = -1;
    showRoots();
  });
  $('btnBack').addEventListener('click', goBack);
  $('btnForward').addEventListener('click', goForward);
  $('btnUp').addEventListener('click', goUp);
  $('btnRefresh').addEventListener('click', refreshCurrent);
  $('navOverview').addEventListener('click', showOverview);
  $('btnFilters').addEventListener('click', () => {
    if (state.view === 'search') {
      $('searchInput').focus();
      return;
    }
    runSearch();
    setTimeout(() => $('searchInput').focus(), 0);
  });

  $('sortSelect').addEventListener('change', (e) => setSort(e.target.value, false));
  $('btnSortDir').addEventListener('click', () => setSort(state.sortKey, true));

  $('btnListView').addEventListener('click', () => setMode('list'));
  $('btnGridView').addEventListener('click', () => setMode('grid'));

  $('btnDetails').addEventListener('click', () => {
    state.detailsOpen = !state.detailsOpen;
    localStorage.setItem('details', state.detailsOpen ? '1' : '0');
    applyDetails();
  });

  $('btnIndex').addEventListener('click', () => openIndexDialog());

  // search
  const searchInput = $('searchInput');
  searchInput.addEventListener('input', () => {
    clearTimeout(state.searchTimer);
    const q = searchInput.value.trim();
    if (!q && !hasFilters()) {
      if (state.view === 'search') exitSearch();
      return;
    }
    state.searchTimer = setTimeout(runSearch, 260);
  });
  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      searchInput.value = '';
      if (!hasFilters()) exitSearch();
      searchInput.blur();
    }
    if (e.key === 'Enter') {
      clearTimeout(state.searchTimer);
      runSearch();
    }
  });

  // filters
  $('filterKind').addEventListener('change', (e) => { state.filters.kind = e.target.value; onFilterChanged(); });
  $('filterSize').addEventListener('change', (e) => { state.filters.size = e.target.value; onFilterChanged(); });
  $('filterDate').addEventListener('change', (e) => { state.filters.days = e.target.value; onFilterChanged(); });
  $('filterScope').addEventListener('change', (e) => { state.filters.scope = e.target.value; onFilterChanged(); });
  $('btnClearFilters').addEventListener('click', () => {
    resetFiltersState();
    if (state.view === 'search') {
      if (!state.query) exitSearch();
      else runSearch();
    }
  });
  $('btnAddExt').addEventListener('click', addCustomExt);
  $('customExt').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); addCustomExt(); }
  });
  $('extChips').addEventListener('click', (e) => {
    const chip = e.target.closest('[data-ext]');
    if (chip) toggleExt(chip.dataset.ext);
  });

  // breadcrumbs
  $('pathbar').addEventListener('click', (e) => {
    const crumb = e.target.closest('[data-nav]');
    if (!crumb) return;
    const p = crumb.dataset.nav;
    if (!p) {
      state.history = [];
      state.hIndex = -1;
      showRoots();
    } else {
      navigate(p);
    }
  });

  // sidebar
  document.querySelector('.sidebar').addEventListener('click', (e) => {
    const remove = e.target.closest('[data-remove-root]');
    if (remove) {
      e.stopPropagation();
      removeRoot(remove.dataset.removeRoot);
      return;
    }
    if (e.target.closest('#navOverview')) return; // handled separately
    const item = e.target.closest('[data-path]');
    if (item) navigate(item.dataset.path);
  });

  // file list
  const wrap = $('listWrap');
  wrap.addEventListener('click', (e) => {
    const sortEl = e.target.closest('[data-sort]');
    if (sortEl) { setSort(sortEl.dataset.sort); return; }

    const act = e.target.closest('[data-act]');
    if (act) {
      handleAction(act.dataset.act, act.dataset.path || '', act.dataset.dir === '1');
      return;
    }

    const extRow = e.target.closest('.ext-row[data-ext]');
    if (extRow) { filterByExt(extRow.dataset.ext); return; }

    const mini = e.target.closest('[data-file]');
    if (mini) { openLocation(mini.dataset.file); return; }

    const folderCard = e.target.closest('.drive-card[data-path], .rootcard[data-path]');
    if (folderCard) { navigate(folderCard.dataset.path); return; }

    const node = e.target.closest('.row[data-path], .file-card[data-path]');
    if (node) {
      const entry = currentEntry(node.dataset.path);
      if (entry) selectEntry(entry, false);
    }
  });

  wrap.addEventListener('dblclick', (e) => {
    const node = e.target.closest('.row[data-path], .file-card[data-path]');
    if (!node) return;
    const entry = currentEntry(node.dataset.path);
    if (entry) openEntry(entry);
  });

  wrap.addEventListener('contextmenu', (e) => {
    const node = e.target.closest('.row[data-path], .file-card[data-path]');
    if (!node) return;
    e.preventDefault();
    const entry = currentEntry(node.dataset.path);
    if (!entry) return;
    selectEntry(entry, false);
    showContextMenu(e.clientX, e.clientY, entry);
  });

  wrap.addEventListener('scroll', hideContextMenu, { passive: true });

  // details pane actions
  $('detailsBody').addEventListener('click', (e) => {
    const act = e.target.closest('[data-act]');
    if (!act) return;
    handleAction(act.dataset.act, act.dataset.path || '', act.dataset.dir === '1');
  });

  // context menu actions
  $('contextMenu').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    handleAction(btn.dataset.act, btn.dataset.path || '', btn.dataset.dir === '1');
    hideContextMenu();
  });

  document.addEventListener('click', (e) => {
    if (!e.target.closest('#contextMenu')) hideContextMenu();
  });
  window.addEventListener('resize', hideContextMenu);

  // index dialog
  $('indexForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const path = $('indexPath').value.trim();
    if (!path) return;
    $('indexDialog').close();
    startIndex(path);
  });
  $('btnIndexCancel').addEventListener('click', () => $('indexDialog').close());
  $('indexSuggest').addEventListener('click', (e) => {
    const chip = e.target.closest('[data-suggest]');
    if (chip) $('indexPath').value = chip.dataset.suggest;
  });

  document.addEventListener('keydown', onKeyDown);
}

function setMode(mode) {
  state.mode = mode;
  localStorage.setItem('mode', mode);
  applyMode();
  if (state.view === 'browse' || state.view === 'search') renderListArea();
}

function refreshCurrent() {
  if (state.view === 'browse' && state.cwd) {
    navigate(state.cwd, false);
  } else if (state.view === 'search') {
    runSearch();
  } else if (state.view === 'overview') {
    showOverview();
  } else {
    loadPlaces().then(showRoots);
  }
}

async function loadPlaces() {
  try {
    const data = await api('/api/places');
    state.drives = data.drives || [];
    state.places = data.places || [];
    renderSidebar();
  } catch (e) {
    toast(e.message);
  }
}

function visibleEntries() {
  if (state.view === 'search') return state.searchResults;
  if (state.view === 'browse' && state.browseData) return sortedBrowse(state.browseData.entries);
  return [];
}

function onKeyDown(e) {
  const target = document.activeElement;
  const typing = target && (/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || target.isContentEditable);

  if ((e.ctrlKey || e.metaKey) && (e.key === 'k' || e.key === 'f')) {
    e.preventDefault();
    $('searchInput').focus();
    $('searchInput').select();
    return;
  }
  if (e.key === 'F5') {
    e.preventDefault();
    refreshCurrent();
    return;
  }
  if (typing) return;

  if (e.altKey && e.key === 'ArrowLeft') { e.preventDefault(); goBack(); return; }
  if (e.altKey && e.key === 'ArrowRight') { e.preventDefault(); goForward(); return; }
  if (e.altKey && e.key === 'ArrowUp') { e.preventDefault(); goUp(); return; }

  if (e.key === 'Backspace') { e.preventDefault(); goUp(); return; }
  if (e.key === 'Enter' && state.selected) {
    const entry = currentEntry(state.selected);
    if (entry) openEntry(entry);
    return;
  }
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    const list = visibleEntries();
    if (!list.length) return;
    e.preventDefault();
    let idx = list.findIndex((x) => x.path === state.selected);
    idx = e.key === 'ArrowDown' ? Math.min(list.length - 1, idx + 1) : Math.max(0, idx - 1);
    selectEntry(list[idx]);
    return;
  }
  if (e.key === 'Escape') {
    hideContextMenu();
  }
}

document.addEventListener('DOMContentLoaded', init);

