import { Emitter } from '../lib/store.js';
import { get, post, put } from '../lib/api.js';
import { baseName, debounce, isInside, pathSegments, samePath, uid } from '../lib/util.js';
import { Pane } from './pane.js';
import { Ops } from './ops.js';

const DEFAULTS = {
  theme: 'system', accent: 'cobalt', density: 'comfortable',
  showHidden: false, foldersFirst: true, confirmDelete: false,
  viewMode: 'details', iconSize: 112, sortKey: 'name', sortDir: 1, groupBy: 'none',
  cols: { ctime: false, mtime: true, type: true, size: true },
  colW: { mtime: 160, ctime: 160, type: 140, size: 96, loc: 260 },
  sidebarOpen: true, sidebarW: 248, detailsOpen: true, detailsW: 328,
  pins: null, recents: [], tabs: [], activeTab: 0, split: false, splitPath: null, expanded: [],
  searchHistory: [], indexIgnore: ['node_modules', '.git'], indexSkipHidden: false,
};

class App extends Emitter {
  constructor() {
    super();
    this.settings = structuredClone(DEFAULTS);
    this.ready = false;
    this.drives = []; this.places = []; this.home = null; this.platform = 'windows'; this.sep = '\\';
    this.roots = []; this.extensions = []; this.indexStatus = null;

    this.tabs = []; this.activeTab = null; this.paneB = null; this.side = 'a'; this.closedTabs = [];
    this.clipboard = null;           // { mode: 'copy' | 'cut', paths }
    this.drag = null;                // { paths, side }
    this.undoStack = []; this.redoStack = [];
    this.jobs = []; this.localJobs = []; this.tasksOpen = false;
    this.toasts = []; this.menu = null; this.dialogs = []; this.palette = null; this.quickLook = null; this.shortcuts = false;

    this.tree = { kids: new Map(), loading: new Set(), expanded: new Set() };
    this._watchers = new Map();
    this._jobTimer = null;
    this.ops = new Ops(this);
    this._save = debounce(() => this.saveSettings(), 700);
    this.layoutChanged = debounce(() => this._layoutChanged(), 300);
  }

  /* --------------------------------- startup -------------------------------- */

  async init() {
    try { const r = await get('/api/settings'); Object.assign(this.settings, r.settings || {}); } catch (_) { /* first run */ }
    this.applyLook();
    this.tree.expanded = new Set(this.settings.expanded || []);
    try {
      const p = await get('/api/places');
      this.drives = p.drives || []; this.places = p.places || [];
      this.home = p.home; this.platform = p.platform; this.sep = p.sep;
    } catch (e) { this.toast(`Could not read drives: ${e.message}`, { kind: 'error' }); }
    if (!this.settings.pins) {
      this.settings.pins = this.places.filter((x) => x.name !== 'Home').map((x) => ({ name: x.name, path: x.path }));
    }
    await Promise.all([this.refreshRoots(), this.refreshExtensions()]);

    const saved = this.settings.tabs?.length ? this.settings.tabs : [this.home];
    for (const path of saved) {
      const pane = new Pane(this, { side: 'a' });
      const tab = { id: uid('t'), pane };
      this.tabs.push(tab);
      pane.open(path, { push: true }).catch(() => {});
    }
    this.activeTab = this.tabs[Math.min(this.settings.activeTab || 0, this.tabs.length - 1)].id;
    if (this.settings.split) {
      this.paneB = new Pane(this, { side: 'b' });
      this.paneB.open(this.settings.splitPath || this.home);
    }
    this.ready = true;
    this.emit();

    setInterval(() => this.pollIndex(), 1500);
    setInterval(() => { if (!document.hidden) this.visiblePanes().forEach((p) => p.checkChanges()); }, 2200);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) this.visiblePanes().forEach((p) => p.checkChanges()); });
    this.pollIndex();
    this.revealInTree(this.pane.path);
  }

  /* -------------------------------- settings -------------------------------- */

  setSettings(patch) {
    Object.assign(this.settings, patch);
    if ('theme' in patch || 'accent' in patch || 'density' in patch) this.applyLook();
    if ('showHidden' in patch || 'foldersFirst' in patch) this.allPanes().forEach((p) => { p.derive(); p.emit(); });
    this._save();
    this.emit();
  }

  applyLook() {
    const d = document.documentElement;
    const { theme, accent, density } = this.settings;
    if (theme === 'system') delete d.dataset.theme; else d.dataset.theme = theme;
    d.dataset.accent = accent; d.dataset.density = density;
    try { localStorage.setItem('fx:look', JSON.stringify({ theme, accent, density })); } catch (_) { /* private mode */ }
  }

  async saveSettings() {
    try { await put('/api/settings', this.settings); } catch (_) { /* non-fatal */ }
  }

  /* --------------------------------- panes ---------------------------------- */

  get tab() { return this.tabs.find((t) => t.id === this.activeTab) || this.tabs[0]; }
  get pane() { return this.side === 'b' && this.paneB ? this.paneB : this.tab.pane; }
  get otherPane() { return this.paneB ? (this.side === 'b' ? this.tab.pane : this.paneB) : null; }
  allPanes() { return [...this.tabs.map((t) => t.pane), ...(this.paneB ? [this.paneB] : [])]; }
  visiblePanes() { return [this.tab?.pane, this.paneB].filter(Boolean); }

  focusSide(side) { if (this.side !== side && (side === 'a' || this.paneB)) { this.side = side; this.emit(); } }

  newTab(path = null, { activate = true } = {}) {
    const pane = new Pane(this, { side: 'a' });
    const tab = { id: uid('t'), pane };
    const i = this.tabs.findIndex((t) => t.id === this.activeTab);
    this.tabs.splice(i + 1, 0, tab);
    if (path) pane.open(path); else pane.showHome();
    if (activate) { this.activeTab = tab.id; this.side = 'a'; }
    this.layoutChanged(); this.emit();
    return tab;
  }

  closeTab(id) {
    if (this.tabs.length === 1) { this.tabs[0].pane.showHome(); return; }
    const i = this.tabs.findIndex((t) => t.id === id);
    if (i < 0) return;
    const [t] = this.tabs.splice(i, 1);
    this.closedTabs.push(t.pane.view === 'browse' ? t.pane.path : null);
    if (this.activeTab === id) this.activeTab = this.tabs[Math.min(i, this.tabs.length - 1)].id;
    this.layoutChanged(); this.emit();
  }

  reopenTab() { if (this.closedTabs.length) this.newTab(this.closedTabs.pop()); }
  selectTab(id) { this.activeTab = id; this.side = 'a'; this.layoutChanged(); this.emit(); }
  cycleTab(dir) {
    const i = this.tabs.findIndex((t) => t.id === this.activeTab);
    this.selectTab(this.tabs[(i + dir + this.tabs.length) % this.tabs.length].id);
  }

  toggleSplit() {
    if (this.paneB) { this.paneB = null; this.side = 'a'; this.setSettings({ split: false }); }
    else {
      this.paneB = new Pane(this, { side: 'b' });
      const p = this.tab.pane;
      if (p.view === 'browse') this.paneB.open(p.path); else this.paneB.showHome();
      this.side = 'b';
      this.setSettings({ split: true });
    }
    this.layoutChanged(); this.emit();
  }

  /** Open a folder in the active pane, a new tab, or the other pane. */
  go(path, { newTab = false, select = null } = {}) {
    if (newTab) return this.newTab(path);
    return this.pane.open(path, { select });
  }

  _layoutChanged() {
    const tabs = this.tabs.map((t) => (t.pane.view === 'browse' ? t.pane.path : null));
    const i = this.tabs.findIndex((t) => t.id === this.activeTab);
    this.setSettings({ tabs, activeTab: Math.max(0, i), splitPath: this.paneB?.view === 'browse' ? this.paneB.path : null });
  }

  selectionChanged() { this.emit(); }

  /* ------------------------------- pins & recents --------------------------- */

  isPinned(path) { return (this.settings.pins || []).some((p) => samePath(p.path, path)); }
  pin(path, name) {
    if (this.isPinned(path)) return;
    this.setSettings({ pins: [...(this.settings.pins || []), { name: name || baseName(path) || path, path }] });
    this.toast(`Pinned “${name || baseName(path)}”`);
  }
  unpin(path) { this.setSettings({ pins: (this.settings.pins || []).filter((p) => !samePath(p.path, path)) }); }
  movePin(from, to) {
    const pins = [...(this.settings.pins || [])];
    const [x] = pins.splice(from, 1);
    pins.splice(to, 0, x);
    this.setSettings({ pins });
  }

  noteVisit(path) {
    const list = [...(this.settings.recents || [])];
    const i = list.findIndex((r) => samePath(r.p, path));
    if (i >= 0) { const [r] = list.splice(i, 1); list.unshift({ ...r, c: r.c + 1, t: Date.now() }); }
    else list.unshift({ p: path, c: 1, t: Date.now() });
    this.settings.recents = list.slice(0, 60);
    this._save();
  }

  /* ----------------------------------- tree --------------------------------- */

  async loadKids(path) {
    const t = this.tree;
    if (t.kids.has(path) || t.loading.has(path)) return;
    t.loading.add(path); this.emit();
    try { t.kids.set(path, (await get('/api/subdirs', { path })).dirs); }
    catch (_) { t.kids.set(path, []); }
    t.loading.delete(path); this.emit();
  }

  toggleExpand(path) {
    const ex = this.tree.expanded;
    if (ex.has(path)) ex.delete(path); else { ex.add(path); this.loadKids(path); }
    this.settings.expanded = [...ex].slice(0, 200);
    this._save(); this.emit();
  }

  async revealInTree(path) {
    if (!path) return;
    const segs = pathSegments(path);
    const parents = segs.slice(0, -1);
    let changed = false;
    for (const s of parents) {
      if (!this.tree.expanded.has(s.path)) { this.tree.expanded.add(s.path); changed = true; }
      await this.loadKids(s.path);
    }
    if (changed) { this.settings.expanded = [...this.tree.expanded].slice(0, 200); this._save(); }
    this.emit();
  }

  invalidateTree(path) {
    if (path) this.tree.kids.delete(path); else this.tree.kids.clear();
    this.tree.expanded.forEach((p) => { if (!path || samePath(p, path)) this.loadKids(p); });
  }

  /* ----------------------------------- index -------------------------------- */

  isIndexed(path) { return !!path && this.roots.some((r) => isInside(path, r.path)); }

  async refreshRoots() { try { this.roots = (await get('/api/roots')).roots; } catch (_) { this.roots = []; } this.emit(); }
  async refreshExtensions() { try { this.extensions = (await get('/api/extensions')).extensions; } catch (_) { this.extensions = []; } this.emit(); }

  async startIndex(paths) {
    try {
      await post('/api/index', { paths, ignore: this.settings.indexIgnore, skipHidden: this.settings.indexSkipHidden });
      this._indexing = true;
      this.toast(`Indexing ${paths.length === 1 ? `“${baseName(paths[0]) || paths[0]}”` : `${paths.length} folders`}…`);
      this.pollIndex();
    } catch (e) { this.toast(e.message, { kind: 'error' }); }
  }

  async pollIndex() {
    try {
      const st = await get('/api/index/status');
      const was = this.indexStatus?.running;
      this.indexStatus = st;
      if (st.running) this._indexing = true;
      else if (this._indexing || was) {
        this._indexing = false;
        if (st.error) this.toast(`Indexing failed: ${st.error}`, { kind: 'error' });
        else this.toast(`Index updated — ${st.added.toLocaleString()} files`, { kind: 'ok' });
        await Promise.all([this.refreshRoots(), this.refreshExtensions()]);
        this.visiblePanes().forEach((p) => p.reload());
      }
      this.emit();
    } catch (_) { /* server restarting */ }
  }

  async removeRoot(path) {
    const ok = await this.confirm({ title: 'Remove from index?', message: `“${path}” and its files will no longer appear in search. Nothing is deleted from disk.`, confirm: 'Remove', danger: true });
    if (!ok) return;
    try {
      await post('/api/index/remove', { path });
      await Promise.all([this.refreshRoots(), this.refreshExtensions()]);
      this.visiblePanes().forEach((p) => p.reload());
      this.toast('Removed from index');
    } catch (e) { this.toast(e.message, { kind: 'error' }); }
  }

  /* ------------------------------------ jobs -------------------------------- */

  /** Start a background operation and resolve when it finishes. */
  job(url, body, { silent = false } = {}) {
    return post(url, body).then(({ id }) => new Promise((resolve) => {
      this._watchers.set(id, { resolve, silent });
      if (!silent) this.tasksOpen = this.tasksOpen || false;
      this.kickJobs();
    }));
  }

  kickJobs() {
    if (this._jobTimer) return;
    const tick = async () => {
      try {
        const { jobs } = await get('/api/jobs');
        this.jobs = jobs;
        for (const j of jobs) {
          const w = this._watchers.get(j.id);
          if (w && j.state !== 'running') {
            this._watchers.delete(j.id);
            const r = await get('/api/jobs/result', { id: j.id });
            w.resolve({ job: r.job, result: r.result || {} });
          }
        }
      } catch (_) { /* ignore */ }
      this.emit();
      if (this._watchers.size || this.jobs.some((j) => j.state === 'running')) this._jobTimer = setTimeout(tick, 280);
      else this._jobTimer = null;
    };
    this._jobTimer = setTimeout(tick, 60);
  }

  async cancelJob(id) { try { await post('/api/jobs/cancel', { id }); } catch (_) { /* ignore */ } }
  async clearJobs() { this.localJobs = this.localJobs.filter((j) => j.state === 'running'); try { await post('/api/jobs/clear'); this.jobs = this.jobs.filter((j) => j.state === 'running'); } catch (_) { /* ignore */ } this.emit(); }
  get allJobs() { return [...this.jobs, ...this.localJobs]; }
  get activeJobs() { return this.allJobs.filter((j) => j.state === 'running'); }

  reloadPanes() { this.visiblePanes().forEach((p) => p.reload()); }

  /* ------------------------------ toasts, menus, dialogs -------------------- */

  toast(message, { kind = 'info', action = null, ms } = {}) {
    const t = { id: uid('toast'), message, kind, action };
    this.toasts = [...this.toasts.slice(-3), t];
    this.emit();
    setTimeout(() => this.dismissToast(t.id), ms ?? (action ? 8000 : kind === 'error' ? 7000 : 3800));
    return t.id;
  }
  dismissToast(id) { if (this.toasts.some((t) => t.id === id)) { this.toasts = this.toasts.filter((t) => t.id !== id); this.emit(); } }

  showMenu(x, y, items, opts = {}) { this.menu = { x, y, items, ...opts }; this.emit(); }
  closeMenu() { if (this.menu) { this.menu = null; this.emit(); } }

  /** Promise-based dialogs, rendered by <DialogHost>. */
  openDialog(desc) {
    return new Promise((resolve) => {
      const d = { id: uid('dlg'), ...desc, resolve };
      this.dialogs = [...this.dialogs, d];
      this.emit();
    });
  }
  closeDialog(id, result) {
    const d = this.dialogs.find((x) => x.id === id);
    if (!d) return;
    this.dialogs = this.dialogs.filter((x) => x.id !== id);
    d.resolve(result);
    this.emit();
  }
  confirm(opts) { return this.openDialog({ kind: 'confirm', ...opts }).then((r) => !!r); }
  prompt(opts) { return this.openDialog({ kind: 'prompt', ...opts }); }
  custom(render, opts = {}) { return this.openDialog({ kind: 'custom', render, ...opts }); }

  openPalette(mode = '') { this.palette = { mode }; this.emit(); }
  closePalette() { if (this.palette) { this.palette = null; this.emit(); } }
  openQuickLook(pane, entry) { this.quickLook = { pane, path: entry.path }; this.emit(); }
  closeQuickLook() { if (this.quickLook) { this.quickLook = null; this.emit(); } }
}

export const app = new App();
window.__app = app; // handy for debugging in the console
