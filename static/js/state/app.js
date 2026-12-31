import { Emitter } from '../lib/store.js';
import { get, post, put } from '../lib/api.js';
import { inApp, native } from '../lib/native.js';
import { baseName, debounce, isInside, samePath, stored, uid } from '../lib/util.js';
import { Pane } from './pane.js';
import { Ops } from './ops.js';
import { media } from './media.js';
import { NewsDialog } from '../ui/news.js';
import { closeEditor } from '../ui/editor.js';

const DEFAULTS = {
  theme: 'system', accent: 'cobalt', density: 'comfortable',
  showHidden: false, foldersFirst: true, confirmDelete: false,
  viewMode: 'details', iconSize: 112, sortKey: 'name', sortDir: 1, groupBy: 'none',
  cols: { ctime: false, mtime: true, type: true, size: true },
  colW: { mtime: 160, ctime: 160, type: 140, size: 96, loc: 260 },
  sidebarOpen: true, sidebarW: 248, detailsOpen: true, detailsW: 328,
  pins: null, recents: [], recentsOpen: false, tabs: [], activeTab: 0, split: false, splitPath: null, treeOpen: [],
  searchHistory: [], openInside: true, autoplay: true, closeToTray: true, hotkey: true, trayHint: false, autoUpdate: true,
};

// What a window has open. Only the first window saves it, to be restored at the next start.
const LAYOUT = ['tabs', 'activeTab', 'split', 'splitPath'];
// What every window keeps to itself after it has started.
const LOCAL = [...LAYOUT, 'treeOpen', 'sidebarOpen', 'detailsOpen'];

class App extends Emitter {
  constructor() {
    super();
    this.settings = structuredClone(DEFAULTS);
    this.ready = false;
    // A second window gets what to show from the native side, before the page runs.
    this.init0 = window.__init || {};
    this.primary = !this.init0.secondary;
    this._dirty = new Set();
    this.drives = []; this.places = []; this.home = null; this.platform = 'windows'; this.sep = '\\';
    this.index = null; this.appInfo = null; this.update = null; this.apps = []; this.maximized = false;

    this.tabs = []; this.activeTab = null; this.paneB = null; this.side = 'a'; this.closedTabs = [];
    this.clipboard = null;           // { mode: 'copy' | 'cut', paths }
    this.drag = null;                // { paths, side }
    this.undoStack = []; this.redoStack = [];
    this.jobs = []; this.localJobs = []; this.tasksOpen = false;
    this.toasts = []; this.menu = null; this.dialogs = []; this.palette = null; this.quickLook = null; this.editor = null; this.shortcuts = false;

    // `expanded` holds `top|path`: the same folder can sit below both the user's name and C:.
    this.tree = { kids: new Map(), loading: new Set(), expanded: new Set() };
    // Clean-up suggestions are prepared in the background and kept from the last run.
    this.cleanup = { data: null, at: 0, busy: null, error: null, ...stored.get('fx:cleanup', {}) };
    this.dups = { scope: '', min: 1048576, res: null, running: false, pick: new Set() };
    this._watchers = new Map();
    this._jobTimer = null;
    this.ops = new Ops(this);
    media.app = this;
    this._save = debounce(() => this.saveSettings(), 700);
    this.layoutChanged = debounce(() => this._layoutChanged(), 300);
  }

  /* --------------------------------- startup -------------------------------- */

  async init() {
    try { const r = await get('/api/settings'); Object.assign(this.settings, r.settings || {}); } catch (_) { /* first run */ }
    this.applyLook();
    delete this.settings.expanded; // 1.0.2 and older opened the tree by itself and saved that
    this.tree.expanded = new Set(this.settings.treeOpen || []);
    try {
      const p = await get('/api/places');
      this.drives = p.drives || []; this.places = p.places || [];
      this.home = p.home; this.platform = p.platform; this.sep = p.sep;
    } catch (e) { this.toast(`Could not read drives: ${e.message}`, { kind: 'error' }); }
    if (!this.settings.pins) {
      this.settings.pins = this.places.filter((x) => x.name !== 'Home').map((x) => ({ name: x.name, path: x.path }));
      this._dirty.add('pins');
    }
    await this.pollIndex(true);
    this.loadUpdate();
    get('/api/app').then((i) => { this.appInfo = i; this.emit(); }).catch(() => {});

    if (!this.primary) Object.assign(this.settings, { tabs: [this.init0.path || null], activeTab: 0, split: false });
    const saved = this.settings.tabs?.length ? this.settings.tabs : [this.home];
    for (const path of saved) {
      const pane = new Pane(this, { side: 'a' });
      const tab = { id: uid('t'), pane };
      this.tabs.push(tab);
      if (!path && this.init0.view) pane.showView(this.init0.view);
      else pane.open(path, { push: true }).catch(() => {});
    }
    this.activeTab = this.tabs[Math.min(this.settings.activeTab || 0, this.tabs.length - 1)].id;
    if (this.settings.split) {
      this.paneB = new Pane(this, { side: 'b' });
      this.paneB.open(this.settings.splitPath || this.home);
    }
    this.ready = true;
    this.emit();
    window.__native = (m) => this.fromWindow(m);
    // Two frames later the first paint is done and the window can appear without a flash.
    requestAnimationFrame(() => requestAnimationFrame(() => native('ready')));

    setInterval(() => this.pollIndex(), 2000);
    setInterval(() => { if (!document.hidden) this.visiblePanes().forEach((p) => p.checkChanges()); }, 2200);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) { this.visiblePanes().forEach((p) => p.checkChanges()); this.pollIndex(true); } else if (this.quickLook) this.closeQuickLook(); });
    // Once the window has settled, and now and then after that.
    setTimeout(() => this.loadCleanup({ quiet: true }), 10000);
    setInterval(() => { if (!document.hidden) this.loadCleanup({ quiet: true }); }, 30 * 60e3);
  }

  /** Messages from the native window. */
  fromWindow(m) {
    switch (m.type) {
      case 'open':
        this.closePalette(); this.closeQuickLook();
        get('/api/file/meta', { path: m.path }).then((x) => {
          const path = x.isDir ? x.path : x.parent, select = x.isDir ? null : x.path;
          const t = this.tabs.find((y) => y.pane.view === 'browse' && samePath(y.pane.path, path));
          if (t) { this.selectTab(t.id); if (select) t.pane.selectOnly([select], true); return; }
          if (this.tab.pane.view === 'home') this.tab.pane.open(path, { select }); else this.newTab(path, { select });
        }).catch(() => this.toast(`“${m.path}” was not found`, { kind: 'error' }));
        break;
      case 'search': this.closeQuickLook(); this.dialogs.forEach((d) => this.closeDialog(d.id, null)); this.openPalette(); break;
      case 'max': this.maximized = m.on; this.emit(); break;
      // The first window was closed; this one now keeps the tabs for the next start.
      case 'primary':
        this.primary = true;
        this.setSettings({ split: !!this.paneB });
        this.layoutChanged();
        break;
      case 'settings': this.syncSettings(); break;
      case 'update': this.loadUpdate(); break;
      // Quitting or closing had to stop for this. It can be tried again afterwards.
      case 'unsaved': closeEditor(); break;
      case 'searchFor': this.closePalette(); this.closeQuickLook(); this.pane.openSearch({ q: m.q, scope: 'all', base: this.pane.cwd, run: true }); break;
      case 'addTab': {
        const t = this.newTab(m.path);
        if (!m.path && m.view) t.pane.showView(m.view);
        break;
      }
      case 'tornOff': if (this.tabs.length > 1) this.closeTab(m.id); break;
      // The page may still be handling the drop itself.
      case 'dragEnd': setTimeout(() => { this.drag = null; this.emit(); }, 400); break;
      case 'menuDone': setTimeout(() => this.reloadPanes(), 300); break;
      case 'dropped': this.ops.droppedFrom(m.to, m.paths); break;
      case 'hotkey': if (!m.on && this.settings.hotkey) this.toast('Ctrl+Alt+Space is used by another program', { kind: 'error' }); break;
      default:
    }
  }

  /* --------------------------------- updates -------------------------------- */

  async loadUpdate() {
    try { this.update = await get('/api/update'); } catch (_) { return; }
    const n = this.update.news;
    if (this.primary && n && !n.seen && !this._told) { this._told = true; this.showNews(); }
    this.emit();
  }
  /** What changed, after an update went in by itself. */
  async showNews() {
    await this.custom((close) => NewsDialog({ close }), { width: 520 });
    try { this.update = await post('/api/update/seen'); } catch (_) { /* shown again next time */ }
  }
  async checkUpdate() { try { this.update = await post('/api/update/check'); this.emit(); } catch (e) { this.toast(e.message, { kind: 'error' }); } }
  async installUpdate() {
    if (this.updating || (this.editor && !(await closeEditor()))) return;
    this.updating = true; this.emit();
    // The installer closes this window. Still here after a while means it did not work.
    setTimeout(() => { this.updating = false; this.emit(); }, 30000);
    try { await post('/api/update/install'); } catch (e) { this.updating = false; this.toast(e.message, { kind: 'error' }); this.emit(); }
  }

  /** Close button: keeps running in the tray unless the user turned that off. */
  closeWindow() {
    if (this.settings.closeToTray && !this.settings.trayHint && inApp) {
      this.confirm({ title: 'Keep RSExplorer ready in the background?', message: 'Closing the window leaves it in the system tray, so it opens instantly and search stays up to date. You can change this in Settings.', confirm: 'Keep it ready', cancel: 'Quit when I close' }).then((keep) => {
        this.setSettings({ trayHint: true, closeToTray: keep });
        this.saveSettings().then(() => { native('tray', { on: keep }); native('close'); });
      });
      return;
    }
    this.saveSettings().then(() => native('close'));
  }

  /* -------------------------------- settings -------------------------------- */

  setSettings(patch) {
    Object.assign(this.settings, patch);
    Object.keys(patch).forEach((k) => this.markDirty(k));
    if ('theme' in patch || 'accent' in patch || 'density' in patch) this.applyLook();
    if ('closeToTray' in patch) native('tray', { on: patch.closeToTray });
    if ('hotkey' in patch) native('hotkey', { on: patch.hotkey });
    if ('showHidden' in patch || 'foldersFirst' in patch) this.allPanes().forEach((p) => { p.derive(); p.emit(); });
    this._save();
    this.emit();
  }

  applyLook() {
    const d = document.documentElement;
    const { theme, accent, density } = this.settings;
    if (theme === 'system') delete d.dataset.theme; else d.dataset.theme = theme;
    d.dataset.accent = accent; d.dataset.density = density;
    native('look', { dark: this.isDark });
    try { localStorage.setItem('fx:look', JSON.stringify({ theme, accent, density })); } catch (_) { /* private mode */ }
  }

  get isDark() { const t = this.settings.theme; return t === 'dark' || (t === 'system' && matchMedia('(prefers-color-scheme: dark)').matches); }

  markDirty(key) { if (this.primary || !LAYOUT.includes(key)) this._dirty.add(key); }

  /** Sends only what this window changed, so windows do not overwrite each other. */
  async saveSettings() {
    if (!this._dirty.size) return;
    const keys = [...this._dirty];
    this._dirty.clear();
    try { await put('/api/settings', Object.fromEntries(keys.map((k) => [k, this.settings[k]]))); } catch (_) { keys.forEach((k) => this._dirty.add(k)); }
  }

  /** Another window saved something: take it over, except what is this window's own. */
  async syncSettings() {
    let saved;
    try { saved = (await get('/api/settings')).settings || {}; } catch (_) { return; }
    const changed = Object.keys(saved).filter((k) => !LOCAL.includes(k) && !this._dirty.has(k) && JSON.stringify(saved[k]) !== JSON.stringify(this.settings[k]));
    if (!changed.length) return;
    changed.forEach((k) => { this.settings[k] = saved[k]; });
    if (changed.some((k) => ['theme', 'accent', 'density'].includes(k))) this.applyLook();
    if (changed.some((k) => ['showHidden', 'foldersFirst'].includes(k))) this.allPanes().forEach((p) => { p.derive(); p.emit(); });
    this.emit();
  }

  /* --------------------------------- panes ---------------------------------- */

  get tab() { return this.tabs.find((t) => t.id === this.activeTab) || this.tabs[0]; }
  get pane() { return this.side === 'b' && this.paneB ? this.paneB : this.tab.pane; }
  get otherPane() { return this.paneB ? (this.side === 'b' ? this.tab.pane : this.paneB) : null; }
  allPanes() { return [...this.tabs.map((t) => t.pane), ...(this.paneB ? [this.paneB] : [])]; }
  visiblePanes() { return [this.tab?.pane, this.paneB].filter(Boolean); }

  focusSide(side) { if (this.side !== side && (side === 'a' || this.paneB)) { this.side = side; this.emit(); } }

  newTab(path = null, { activate = true, select = null } = {}) {
    const pane = new Pane(this, { side: 'a' });
    const tab = { id: uid('t'), pane };
    const i = this.tabs.findIndex((t) => t.id === this.activeTab);
    this.tabs.splice(i + 1, 0, tab);
    if (path) pane.open(path, { select }); else pane.showHome();
    if (activate) { this.activeTab = tab.id; this.side = 'a'; }
    this.layoutChanged(); this.emit();
    return tab;
  }

  closeTab(id) {
    // Closing the only tab closes the window.
    if (this.tabs.length === 1) { if (inApp) this.closeWindow(); else this.tabs[0].pane.showHome(); return; }
    const i = this.tabs.findIndex((t) => t.id === id);
    if (i < 0) return;
    const [t] = this.tabs.splice(i, 1);
    this.closedTabs.push(t.pane.view === 'browse' ? t.pane.path : null);
    if (this.activeTab === id) this.activeTab = this.tabs[Math.min(i, this.tabs.length - 1)].id;
    this.layoutChanged(); this.emit();
  }

  /** Opens what a tab shows in a window of its own. */
  tabInNewWindow(tab, cmd = 'newWindow', extra = {}) {
    const p = tab.pane;
    const path = p.view === 'browse' ? p.path : p.view === 'search' ? p.search?.base : null;
    native(cmd, { id: tab.id, path: path || null, view: path ? null : p.view, ...extra });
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
    if (newTab) return this.newTab(path, { select });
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
    // A folder already listed keeps its place; only new ones go on top.
    if (i >= 0) list[i] = { ...list[i], c: list[i].c + 1, t: Date.now() };
    else list.unshift({ p: path, c: 1, t: Date.now() });
    // Full: forget the one visited longest ago, wherever it sits.
    while (list.length > 100) list.splice(list.reduce((old, r, k) => (r.t < list[old].t ? k : old), 0), 1);
    this.settings.recents = list;
    this.markDirty('recents');
    this._save();
  }

  /* ----------------------------------- tree --------------------------------- */

  async loadKids(path, again = false) {
    const t = this.tree;
    if ((t.kids.has(path) && !again) || t.loading.has(path)) return;
    t.loading.add(path); this.emit();
    try { t.kids.set(path, (await get('/api/subdirs', { path })).dirs); }
    catch (_) { t.kids.set(path, []); }
    t.loading.delete(path); this.emit();
  }

  isOpen(top, path) { return this.tree.expanded.has(`${top}|${path}`); }

  /** Only the user opens and closes folders in the tree, and it stays the way they left it. */
  toggleExpand(top, path) {
    const ex = this.tree.expanded, key = `${top}|${path}`;
    if (ex.has(key)) ex.delete(key); else ex.add(key);
    this.settings.treeOpen = [...ex].slice(-200);
    this.markDirty('treeOpen');
    this._save(); this.emit();
  }

  /** Where the open folder shows up in the tree as it is now: itself, or the closest folder
      above it that is visible. Nothing when a pinned folder is lit already. */
  treeFocus() {
    const cwd = this.pane.cwd;
    if (!cwd || this.isPinned(cwd)) return null;
    const top = [this.home, ...this.drives.map((d) => d.mount)].filter((t) => t && isInside(cwd, t)).sort((x, y) => y.length - x.length)[0];
    if (!top) return null;
    let at = top;
    while (this.isOpen(top, at)) {
      const next = (this.tree.kids.get(at) || []).find((d) => (this.settings.showHidden || !d.hidden) && isInside(cwd, d.path));
      if (!next) break;
      at = next.path;
    }
    return { top, path: at, exact: samePath(at, cwd) };
  }

  /** Folders changed on disk: read the visible ones again, forget the rest. */
  invalidateTree(path) {
    const open = new Set([...this.tree.expanded].map((k) => k.slice(k.indexOf('|') + 1)));
    for (const p of [...this.tree.kids.keys()]) {
      if (path && !samePath(p, path)) continue;
      if (open.has(p)) this.loadKids(p, true); else this.tree.kids.delete(p);
    }
  }

  /* ---------------------------------- cleanup ------------------------------- */

  /** Refreshes the suggestions without ever blanking what is on screen. */
  async loadCleanup({ force = false, quiet = false } = {}) {
    const c = this.cleanup;
    if (c.busy) { if (!force) return c.busy; await c.busy; }
    if (!force && c.data?.ready && Date.now() - c.at < 3 * 60e3) return null;
    c.busy = get('/api/cleanup', { quiet }).then((data) => {
      Object.assign(c, { data, at: Date.now(), error: null });
      stored.set('fx:cleanup', { data, at: c.at });
    }).catch((e) => { c.error = e.message; }).finally(() => { c.busy = null; this.emit(); });
    this.emit();
    return c.busy;
  }

  /** Takes deleted items off the list at once; the full refresh follows. */
  forgetCleanup(paths) {
    const gone = new Set(paths), d = this.cleanup.data;
    if (!d || !gone.size) return;
    const review = d.review.map((c) => { const items = c.items.filter((i) => !gone.has(i.path)); return { ...c, items, count: items.length, size: items.reduce((n, i) => n + i.size, 0) }; }).filter((c) => c.count);
    this.cleanup.data = { ...d, review };
    this.emit();
  }

  /* ----------------------------------- index -------------------------------- */

  isIndexed(path) { return !!path && !!this.index && this.index.roots.some((r) => isInside(path, r.path)); }
  get indexBusy() { return !!this.index && ['first', 'catchup'].includes(this.index.phase); }

  /** Status of the background indexer. Asked often while it works, rarely when it rests. */
  async pollIndex(now = false) {
    this._ixTick = (this._ixTick || 0) + 1;
    if (!now && (document.hidden || (!this.indexBusy && this._ixTick % 5))) return;
    try {
      const was = this.index;
      this.index = await get('/api/index/status');
      if (was && was.phase === 'first' && this.index.phase === 'idle') {
        this.toast(`This PC is ready to search: ${this.index.files.toLocaleString()} files`, { kind: 'ok' });
        this.reloadPanes();
        this.loadCleanup({ force: true, quiet: true });
      }
      if (!was || was.items !== this.index.items || was.phase !== this.index.phase || was.progress !== this.index.progress || was.resting !== this.index.resting) this.emit();
    } catch (_) { /* server restarting */ }
  }

  async pauseIndex(paused) { try { this.index = await post('/api/index/pause', { paused }); this.emit(); } catch (e) { this.toast(e.message, { kind: 'error' }); } }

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

  openPalette(mode = '') {
    this.palette = { mode }; this.emit();
    if (!this.apps.length) get('/api/apps').then((r) => { this.apps = r.apps; this.emit(); }).catch(() => {});
  }
  closePalette() { if (this.palette) { this.palette = null; this.emit(); } }
  /** `opts.list` gives the files to step through; `opts.play` means the user asked to open it. */
  openQuickLook(pane, entry, opts = {}) { this.quickLook = { pane, path: entry.path, entry, ...opts }; this.emit(); }
  closeQuickLook() { if (this.quickLook) { this.quickLook = null; this.emit(); } }
}

export const app = new App();
window.__app = app; // handy for debugging in the console
