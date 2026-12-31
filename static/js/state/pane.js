import { Emitter } from '../lib/store.js';
import { get, post, qs } from '../lib/api.js';
import { baseName, collator, parentPath, samePath } from '../lib/util.js';
import { kindOf, typeName, KIND_LABEL, KIND_ORDER, kindExts } from '../lib/icons.js';

let seq = 0;
const DAY = 86400;

function dateBucket(ts) {
  const n = new Date();
  const sod = new Date(n.getFullYear(), n.getMonth(), n.getDate()).getTime() / 1000;
  if (ts >= sod) return [0, 'Today'];
  if (ts >= sod - DAY) return [1, 'Yesterday'];
  if (ts >= sod - 6 * DAY) return [2, 'Earlier this week'];
  if (ts >= sod - 13 * DAY) return [3, 'Last week'];
  if (ts >= sod - 30 * DAY) return [4, 'Earlier this month'];
  if (ts >= sod - 365 * DAY) return [5, 'Earlier this year'];
  return [6, 'A long time ago'];
}
function sizeBucket(n) {
  if (n === 0) return [0, 'Empty'];
  if (n < 16 * 1024) return [1, 'Tiny (under 16 KB)'];
  if (n < 1024 * 1024) return [2, 'Small (under 1 MB)'];
  if (n < 128 * 1024 * 1024) return [3, 'Medium (under 128 MB)'];
  if (n < 1024 ** 3) return [4, 'Large (under 1 GB)'];
  return [5, '1 GB and larger'];
}

export class Pane extends Emitter {
  constructor(app, { side = 'a' } = {}) {
    super();
    this.app = app;
    this.id = ++seq;
    this.side = side;
    this.view = 'home';             // home | browse | search | overview | usage | cleanup | bin
    this.path = null;
    this.data = null;
    this.loading = false;
    this.error = null;
    this.history = [];
    this.hIndex = -1;
    this.sel = new Set();
    this.cursor = null;
    this.anchor = null;
    this.filter = '';
    this.renaming = null;
    this.items = [];
    this.order = [];
    this.groups = null;
    this.map = new Map();
    this.dirSizes = new Map();
    this.sizing = false;
    this.cols = 1;
    this.sig = null;
    this.search = null;
    this.usagePath = null;
    this.sortKey = app.settings.sortKey;
    this.sortDir = app.settings.sortDir;
    this.viewMode = app.settings.viewMode;
    this.groupBy = app.settings.groupBy;
    this.scrollTop = 0;
    this._tok = 0;
    this._stok = 0;
    this.itemsRev = 0;
  }

  /* --------------------------------- labels --------------------------------- */

  get title() {
    switch (this.view) {
      case 'browse': return baseName(this.path) || this.path || 'Folder';
      case 'search': return 'Search';
      case 'overview': return 'Overview';
      case 'usage': return 'Storage';
      case 'cleanup': return 'Cleanup';
      case 'bin': return this.app.ops.trashName;
      default: return 'This PC';
    }
  }
  get isBrowse() { return this.view === 'browse'; }
  get cwd() { return this.view === 'browse' ? this.path : (this.view === 'search' ? this.search?.base : null) || null; }

  /* ------------------------------- navigation ------------------------------- */

  _push(token) {
    this.history = this.history.slice(0, this.hIndex + 1);
    if (this.history[this.history.length - 1] !== token) this.history.push(token);
    this.hIndex = this.history.length - 1;
  }

  /** For a new tab: the folder it is about to open, with what `twin` already knows about it. */
  startAt(path, twin = null) {
    this.view = 'browse';
    this.path = path;
    if (!twin) { this.loading = true; return; }
    for (const k of ['data', 'sig', 'dirSizes', 'scrollTop', 'viewMode', 'sortKey', 'sortDir', 'groupBy']) this[k] = twin[k];
    this.dirSizes = new Map(twin.dirSizes);
    this.derive();
  }

  async open(path, { push = true, select = null, quiet = false, note = true } = {}) {
    if (!path) return this.showHome(push);
    const tok = ++this._tok;
    if (!quiet) { this.loading = true; this.emit(); }
    try {
      const d = await get('/api/browse', { path });
      if (tok !== this._tok) return;
      const changedFolder = !this.data || !samePath(this.path, d.path) || this.view !== 'browse';
      this.view = 'browse';
      this.path = d.path;
      this.data = d;
      this.sig = d.sig;
      this.error = null;
      this.search = null;
      if (push) this._push(d.path);
      if (changedFolder) {
        this.filter = '';
        this.sel = new Set();
        this.cursor = this.anchor = null;
        this.dirSizes = new Map();
        this.scrollTop = 0;
        if (note) this.app.noteVisit(d.path);
      } else {
        // Keep selection across silent refreshes, dropping vanished items.
        const names = new Set(d.entries.map((e) => e.path));
        this.sel = new Set([...this.sel].filter((p) => names.has(p)));
        if (this.cursor && !names.has(this.cursor)) this.cursor = null;
      }
      this.renaming = null;
      this.derive();
      if (select) this.selectOnly(Array.isArray(select) ? select : [select], true);
      this.app.layoutChanged();
    } catch (e) {
      if (tok !== this._tok) return;
      this.view = 'browse';
      this.path = path;
      this.data = null;
      this.error = { message: e.message, status: e.status };
      if (push) this._push(path);
      this.derive();
    } finally {
      if (tok === this._tok) { this.loading = false; this.emit(); }
    }
  }

  reload(opts = {}) {
    if (this.view === 'browse' && this.path) return this.open(this.path, { push: false, quiet: true, ...opts });
    if (this.view === 'search') return this.runSearch();
    this.emit();
    return Promise.resolve();
  }

  showHome(push = true) {
    this._tok++;
    this.view = 'home';
    this.path = null;
    this.data = null;
    this.error = null;
    this.search = null;
    this.sel = new Set();
    if (push) this._push('view:home');
    this.derive();
    this.app.layoutChanged();
    this.emit();
  }

  showView(name, push = true, arg = null) {
    this._tok++;
    if (name === 'home') return this.showHome(push);
    this.view = name;
    this.error = null;
    this.sel = new Set();
    if (name === 'usage') this.usagePath = arg || this.usagePath || (this.view === 'browse' ? this.path : null);
    if (push) this._push(name === 'usage' ? `view:usage:${this.usagePath || ''}` : `view:${name}`);
    this.derive();
    this.app.layoutChanged();
    this.emit();
  }

  navigate(target, push = true) {
    if (!target || target === 'view:home') return this.showHome(push);
    if (target.startsWith('view:usage')) { this.usagePath = target.slice(11) || null; return this.showView('usage', push, this.usagePath); }
    if (target.startsWith('view:search')) return this.openSearch({}, push);
    if (target.startsWith('view:')) return this.showView(target.slice(5), push);
    return this.open(target, { push });
  }

  back() { if (this.hIndex > 0) { this.hIndex--; this.navigate(this.history[this.hIndex], false); } }
  forward() { if (this.hIndex + 1 < this.history.length) { this.hIndex++; this.navigate(this.history[this.hIndex], false); } }
  canBack() { return this.hIndex > 0; }
  canForward() { return this.hIndex + 1 < this.history.length; }
  canUp() { return this.view === 'search' ? !!this.search?.base : this.view === 'browse' ? true : false; }
  up() {
    if (this.view === 'search') { if (this.search?.base) this.open(this.search.base); return; }
    if (this.view !== 'browse') return;
    const par = this.data?.parent ?? parentPath(this.path);
    const from = this.path;
    if (par) this.open(par, { select: from });
    else this.showHome();
  }

  /** Cheap poll: if the folder changed on disk, reload quietly. */
  async checkChanges() {
    if (this.view !== 'browse' || !this.path || this.loading || this.renaming) return;
    try {
      const r = await get('/api/watch', { path: this.path });
      if (r.sig !== this.sig && this.view === 'browse') await this.reload();
    } catch (e) {
      if (e.status === 404 && this.view === 'browse') {
        const par = parentPath(this.path);
        if (par) this.open(par, { push: false }); else this.showHome(false);
      }
    }
  }

  /* ------------------------------ derive / sort ----------------------------- */

  sourceItems() {
    if (this.view === 'search') return this.search?.mode === 'content' ? [] : (this.search?.results || []);
    if (this.view === 'browse' && this.data) return this.data.entries;
    return [];
  }

  derive() {
    const { settings } = this.app;
    let items = this.sourceItems();
    if (!settings.showHidden && this.view === 'browse') items = items.filter((e) => !e.hidden);
    if (this.filter) {
      const f = this.filter.toLowerCase();
      items = items.filter((e) => e.name.toLowerCase().includes(f));
    }
    if (this.view === 'browse') items = this.sorted(items);
    this.items = items;
    this.map = new Map(items.map((e) => [e.path, e]));
    this.groups = this.groupBy !== 'none' && this.view === 'browse' ? this.buildGroups(items) : null;
    this.order = this.groups ? this.groups.flatMap((g) => g.items.map((e) => e.path)) : items.map((e) => e.path);
    this.itemsRev++;
    // Drop selection that is no longer visible.
    if (this.sel.size) this.sel = new Set([...this.sel].filter((p) => this.map.has(p)));
  }

  sizeOf(e) { return e.isDir ? (this.dirSizes.get(e.path) ?? e.dirSize ?? -1) : e.size; }

  sorted(list) {
    const dir = this.sortDir;
    const ff = this.app.settings.foldersFirst;
    const key = this.sortKey;
    const byName = (a, b) => collator.compare(a.name, b.name);
    const arr = [...list];
    arr.sort((a, b) => {
      if (ff && a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      let r = 0;
      switch (key) {
        case 'size': r = this.sizeOf(a) - this.sizeOf(b); break;
        case 'mtime': r = a.mtime - b.mtime; break;
        case 'ctime': r = a.ctime - b.ctime; break;
        case 'type': r = collator.compare(typeName(a), typeName(b)); break;
        default: r = byName(a, b) * dir; return r;
      }
      return r === 0 ? byName(a, b) : r * dir;
    });
    return arr;
  }

  buildGroups(items) {
    const map = new Map();
    const add = (rank, label, e) => {
      const k = `${rank}:${label}`;
      if (!map.has(k)) map.set(k, { key: k, rank, label, items: [] });
      map.get(k).items.push(e);
    };
    for (const e of items) {
      if (e.isDir && this.groupBy !== 'name') { add(-1, 'Folders', e); continue; }
      switch (this.groupBy) {
        case 'type': { const k = kindOf(e); add(KIND_ORDER.indexOf(k), k === 'folder' ? 'Folders' : KIND_LABEL[k], e); break; }
        case 'mtime': { const [r, l] = dateBucket(e.mtime); add(r, l, e); break; }
        case 'size': { const [r, l] = sizeBucket(e.size); add(r, l, e); break; }
        case 'name': { const c = (e.name[0] || '#').toUpperCase(); add(/[A-Z]/.test(c) ? c.charCodeAt(0) : 200, /[A-Z]/.test(c) ? c : '#', e); break; }
        default: add(0, '', e);
      }
    }
    const groups = [...map.values()].sort((a, b) => a.rank - b.rank);
    if (this.groupBy === 'size' && this.sortKey === 'size' && this.sortDir < 0) groups.reverse();
    if (this.groupBy === 'mtime' && this.sortKey === 'mtime' && this.sortDir > 0) groups.reverse();
    return groups;
  }

  setSort(key, toggle = true) {
    if (this.view === 'search' && this.search) {
      // Best match first, until a column is clicked. A third click goes back to best match.
      const s = this.search, k = sortParam(key), up = key === 'name' || key === 'type' ? 1 : -1;
      if (s.sort !== k) { s.sort = k; s.sortKey = key; s.sortDir = up; } else if (toggle && s.sortDir === up) s.sortDir = -up; else { s.sort = ''; s.sortKey = ''; }
      this.runSearch(); return;
    }
    if (this.sortKey === key && toggle) this.sortDir = -this.sortDir;
    else { this.sortKey = key; this.sortDir = key === 'name' || key === 'type' ? 1 : -1; }
    this.app.setSettings({ sortKey: this.sortKey, sortDir: this.sortDir });
    this.derive();
    this.emit();
  }
  setSortDir(dir) { this.sortDir = dir; this.app.setSettings({ sortDir: dir }); this.derive(); this.emit(); }
  setView(mode) { this.viewMode = mode; this.app.setSettings({ viewMode: mode }); this.emit(); }
  setGroup(g) { this.groupBy = g; this.app.setSettings({ groupBy: g }); this.derive(); this.emit(); }
  /** From the filter box to the full search, taking the typed text along. */
  searchFromFilter(scope = 'here') {
    const q = this.filter.trim(), base = this.path;
    this.filter = '';
    this.openSearch({ q, base, scope, run: true });
  }
  setFilter(s) { this.filter = s; this.derive(); this.emit(); }

  async calcSizes() {
    if (this.view !== 'browse' || this.sizing) return;
    this.sizing = true; this.emit();
    try {
      const d = await get('/api/analyze/usage', { path: this.path });
      for (const it of d.items) if (it.isDir) this.dirSizes.set(it.path, it.size);
      if (this.sortKey === 'size') this.derive();
      this.sizesShown = true;
    } catch (e) { this.app.toast(e.message, { kind: 'error' }); }
    this.sizing = false; this.emit();
  }

  /* -------------------------------- selection ------------------------------- */

  selectedEntries() { return [...this.sel].map((p) => this.map.get(p)).filter(Boolean); }
  selectedPaths() { return [...this.sel].filter((p) => this.map.has(p)); }
  /** What a command should act on: the selection, or the open folder itself. */
  targets() { return this.selectedEntries(); }

  selectOnly(paths, scroll = false) {
    this.sel = new Set(paths.filter((p) => this.map.has(p)));
    const last = paths[paths.length - 1];
    if (this.map.has(last)) { this.cursor = last; this.anchor = last; }
    if (scroll) this.scrollTo = last;
    this.app.selectionChanged(this);
    this.emit();
  }
  toggle(path) {
    const s = new Set(this.sel);
    if (s.has(path)) s.delete(path); else s.add(path);
    this.sel = s; this.cursor = path; this.anchor = path;
    this.app.selectionChanged(this); this.emit();
  }
  selectRange(path, additive = false) {
    const a = this.order.indexOf(this.anchor ?? this.cursor ?? path);
    const b = this.order.indexOf(path);
    if (b < 0) return;
    const [lo, hi] = a < 0 ? [b, b] : [Math.min(a, b), Math.max(a, b)];
    const s = additive ? new Set(this.sel) : new Set();
    for (let i = lo; i <= hi; i++) s.add(this.order[i]);
    this.sel = s; this.cursor = path;
    this.app.selectionChanged(this); this.emit();
  }
  selectAll() { this.sel = new Set(this.order); this.app.selectionChanged(this); this.emit(); }
  invertSelection() { this.sel = new Set(this.order.filter((p) => !this.sel.has(p))); this.app.selectionChanged(this); this.emit(); }
  clearSel() { if (!this.sel.size) return; this.sel = new Set(); this.app.selectionChanged(this); this.emit(); }
  setSelection(set) { this.sel = set; this.app.selectionChanged(this); this.emit(); }

  /** Arrow-key movement. `delta` counts items (±1) or whole rows (±cols) in grid layouts. */
  moveCursor(delta, { extend = false } = {}) {
    if (!this.order.length) return;
    let i = this.cursor ? this.order.indexOf(this.cursor) : -1;
    i = i < 0 ? (delta > 0 ? 0 : this.order.length - 1) : Math.min(this.order.length - 1, Math.max(0, i + delta));
    const p = this.order[i];
    this.scrollTo = p;
    if (extend) this.selectRange(p); else { this.selectOnly([p]); }
    this.scrollTo = p;
  }
  cursorTo(edge, { extend = false } = {}) {
    if (!this.order.length) return;
    const p = edge === 'home' ? this.order[0] : this.order[this.order.length - 1];
    this.scrollTo = p;
    if (extend) this.selectRange(p); else this.selectOnly([p]);
    this.scrollTo = p;
  }

  /** Type-ahead: jump to the next item starting with the typed text. */
  typeahead(ch) {
    const now = Date.now();
    this._ta = (now - (this._taT || 0) > 900 ? '' : this._ta || '') + ch.toLowerCase();
    this._taT = now;
    const list = this.items.length ? this.order.map((p) => this.map.get(p)) : [];
    const at = list.findIndex((e) => e.path === this.cursor);
    // The same key again and again steps through everything starting with it, round and round.
    // Different keys spell out the start of a name, and may stay on the current one.
    const find = (typed) => {
      const repeat = [...typed].every((c) => c === typed[0]);
      const from = Math.max(0, repeat ? at + 1 : at);
      const text = repeat ? typed[0] : typed;
      return [...list.slice(from), ...list.slice(0, from)].find((e) => e.name.toLowerCase().startsWith(text));
    };
    let hit = find(this._ta);
    // Nothing is spelled that way, so this key starts afresh: D, D, then A goes to the A's.
    if (!hit && this._ta.length > 1) { this._ta = ch.toLowerCase(); hit = find(this._ta); }
    if (hit) { this.scrollTo = hit.path; this.selectOnly([hit.path]); this.scrollTo = hit.path; }
  }

  startRename(path) { this.renaming = path; this.scrollTo = path; this.emit(); }

  /* --------------------------------- search --------------------------------- */

  openSearch(init = {}, push = true) {
    const prev = this.search;
    const base = init.base !== undefined ? init.base : (this.view === 'browse' ? this.path : prev?.base || null);
    this._tok++;
    this.view = 'search';
    this.search = {
      q: '', scope: base ? 'here' : 'all', mode: 'names', kind: 'all', ext: [], size: '', days: '', label: '', star: false,
      results: [], total: 0, totalSize: 0, tookMs: 0, loading: false, matches: [], scanned: 0, matchedFiles: 0, truncated: false,
      regex: false, caseSensitive: false, error: null,
      ...init, base,
    };
    this.error = null;
    this.sel = new Set();
    if (push) this._push('view:search');
    this.derive();
    this.app.layoutChanged();
    this.emit();
    if (this.search.q || this.search.label || this.search.star || this.search.ext.length || this.search.kind !== 'all' || init.run) this.runSearch();
    return Promise.resolve();
  }

  patchSearch(patch, { run = true } = {}) {
    if (!this.search) return;
    Object.assign(this.search, patch);
    this.emit();
    if (run) this.runSearchSoon();
  }

  runSearchSoon() {
    clearTimeout(this._st);
    this._st = setTimeout(() => this.runSearch(), this.search?.mode === 'content' ? 260 : 60);
  }

  async runSearch() {
    const s = this.search;
    if (!s) return;
    clearTimeout(this._st);
    const tok = ++this._stok;
    s.loading = true; s.error = null;
    this.emit();
    try {
      if (s.mode === 'content') {
        if (!s.q.trim()) { s.matches = []; s.matchedFiles = 0; s.scanned = 0; s.loading = false; this.emit(); return; }
        const exts = s.ext.length ? s.ext : (s.kind !== 'all' ? kindExts(s.kind) : []);
        const r = await post('/api/analyze/grep', {
          path: s.base || this.app.home, query: s.q, regex: s.regex, caseSensitive: s.caseSensitive,
          exts, id: Date.now(),
        });
        if (tok !== this._stok) return;
        s.matches = r.matches; s.matchedFiles = r.matchedFiles; s.scanned = r.scanned; s.truncated = r.truncated; s.tookMs = r.tookMs;
      } else {
        const exts = s.ext.length ? s.ext : (s.kind !== 'all' ? kindExts(s.kind) : []);
        const size = sizeRange(s.size);
        const r = await get('/api/search', {
          q: s.q, ext: exts.join(','), kind: s.kindOnly, minSize: size.min, maxSize: size.max, days: s.days,
          scope: s.scope === 'here' ? s.base : '', label: s.label, star: s.star,
          sort: s.sort || '', dir: s.sortDir > 0 ? 'asc' : 'desc', limit: 1000,
        });
        if (tok !== this._stok) return;
        s.live = r.live; s.results = r.entries; s.total = r.total; s.totalSize = r.totalSize; s.tookMs = r.tookMs;
        this.derive();
      }
    } catch (e) {
      if (tok !== this._stok) return;
      s.error = e.message;
      if (e.status === 409) s.error = null;
    } finally {
      if (tok === this._stok) { s.loading = false; this.emit(); }
    }
  }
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
const sortParam = (k) => ({ mtime: 'mtime', size: 'size', type: 'ext', ctime: 'mtime' }[k] || 'name');
