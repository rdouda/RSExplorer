import { Emitter } from '../lib/store.js';
import { get, post, put } from '../lib/api.js';
import { inApp, native } from '../lib/native.js';
import { baseName, debounce, isInside, parentPath, samePath, stored, uid } from '../lib/util.js';
import { visit } from '../lib/recents.js';
import { LOOK, applyLook, isDark, systemDark } from '../lib/themes.js';
import { Pane } from './pane.js';
import { Ops } from './ops.js';
import { media } from './media.js';
import { NewsDialog } from '../ui/news.js';
import { closeEditor } from '../ui/editor.js';

const DEFAULTS = {
  theme: 'system', lightStyle: 'light', darkStyle: 'dark', accent: 'cobalt', density: 'comfortable',
  showHidden: false, foldersFirst: true, confirmDelete: false,
  viewMode: 'details', iconSize: 112, sortKey: 'name', sortDir: 1, groupBy: 'none',
  cols: { ctime: false, mtime: true, type: true, size: true },
  colW: { mtime: 160, ctime: 160, type: 140, size: 96, loc: 260 },
  sidebarOpen: true, sidebarW: 248, detailsOpen: true, detailsW: 328,
  pins: null, recents: [], recentsOpen: false, tabs: [], activeTab: 0, split: false, tabsB: [], activeTabB: 0, splitAt: 0.5, treeOpen: [],
  searchHistory: [], openInside: true, autoplay: true, closeToTray: true, hotkey: true, trayHint: false, autoUpdate: true,
};

// What a window has open. Only the first window saves it, to be restored at the next start.
const LAYOUT = ['tabs', 'activeTab', 'split', 'tabsB', 'activeTabB'];
// What every window keeps to itself after it has started.
const LOCAL = [...LAYOUT, 'splitAt', 'treeOpen', 'sidebarOpen', 'detailsOpen'];

const noTabs = () => ({ tabs: [], active: null });
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });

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

    // Left and right side of the window, each with tabs of its own. Without a split all are in `a`.
    this.groups = { a: noTabs(), b: noTabs() };
    this.side = 'a'; this.closedTabs = [];
    this.tabDrag = null;             // { id, side, done } while a tab is dragged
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
      this.drives = p.drives || []; this.places = p.places || []; this._drivesAt = Date.now();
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
    const restore = (side, paths, active) => {
      const g = this.groups[side];
      for (const path of paths) {
        const pane = new Pane(this, { side });
        g.tabs.push({ id: uid('t'), pane });
        if (!path && side === 'a' && this.init0.view) pane.showView(this.init0.view);
        // Tabs that come back by themselves are not visits.
        else pane.open(path, { note: !this.primary }).catch(() => {});
      }
      g.active = g.tabs[Math.min(active || 0, g.tabs.length - 1)].id;
    };
    const s = this.settings;
    restore('a', s.tabs?.length ? s.tabs : [this.home], s.activeTab);
    if (s.split) restore('b', s.tabsB?.length ? s.tabsB : [s.splitPath || this.home], s.activeTabB);
    this.ready = true;
    this.emit();
    window.__native = (m) => this.fromWindow(m);
    // Two frames later the first paint is done and the window can appear without a flash.
    requestAnimationFrame(() => requestAnimationFrame(() => native('ready')));

    setInterval(() => this.pollIndex(), 2000);
    setInterval(() => { if (!document.hidden) this.visiblePanes().forEach((p) => p.checkChanges()); this.checkDrives(); }, 2200);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) { this.visiblePanes().forEach((p) => p.checkChanges()); this.pollIndex(true); this.checkDrives(true); } else if (this.quickLook) this.closeQuickLook(); });
    systemDark.addEventListener('change', () => { this.applyLook(); this.emit(); });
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
    if (LOOK.some((k) => k in patch)) this.applyLook();
    if ('closeToTray' in patch) native('tray', { on: patch.closeToTray });
    if ('hotkey' in patch) native('hotkey', { on: patch.hotkey });
    if ('showHidden' in patch || 'foldersFirst' in patch) this.allPanes().forEach((p) => { p.derive(); p.emit(); });
    this._save();
    this.emit();
  }

  applyLook() {
    applyLook(this.settings);
    native('look', { dark: this.isDark, bg: getComputedStyle(document.documentElement).getPropertyValue('--bg').trim() });
    try { localStorage.setItem('fx:look', JSON.stringify(Object.fromEntries(LOOK.map((k) => [k, this.settings[k]])))); } catch (_) { /* private mode */ }
  }

  get isDark() { return isDark(this.settings); }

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
    if (changed.some((k) => LOOK.includes(k))) this.applyLook();
    if (changed.some((k) => ['showHidden', 'foldersFirst'].includes(k))) this.allPanes().forEach((p) => { p.derive(); p.emit(); });
    this.emit();
  }

  /* --------------------------------- panes ---------------------------------- */

  /** Every tab of the window, left side first. */
  get tabs() { return [...this.groups.a.tabs, ...this.groups.b.tabs]; }
  tabOf(side) { const g = this.groups[side]; return g.tabs.find((t) => t.id === g.active) || g.tabs[0]; }
  sideOf(id) { return ['a', 'b'].find((s) => this.groups[s].tabs.some((t) => t.id === id)); }
  get tab() { return this.tabOf(this.side) || this.tabOf('a'); }
  get pane() { return this.tab.pane; }
  /** The right side, when the window is split. */
  get paneB() { return this.tabOf('b')?.pane || null; }
  get otherSide() { return this.side === 'a' ? 'b' : 'a'; }
  get otherPane() { return this.paneB ? this.tabOf(this.otherSide).pane : null; }
  allPanes() { return this.tabs.map((t) => t.pane); }
  visiblePanes() { return [this.tabOf('a')?.pane, this.paneB].filter(Boolean); }

  focusSide(side) { if (this.side !== side && (side === 'a' || this.paneB)) { this.side = side; this.emit(); } }

  newTab(path = null, { activate = true, select = null, side = this.side } = {}) {
    const g = this.groups[side], first = !g.tabs.length;
    const pane = new Pane(this, { side });
    const tab = { id: uid('t'), pane };
    g.tabs.splice(g.tabs.findIndex((t) => t.id === g.active) + 1, 0, tab);
    if (first) g.active = tab.id;
    let ready = null;
    if (path) {
      // A folder that is on screen already is shown at once. Any other gets a moment to load
      // before the tab comes to the front, so nothing half empty flashes by.
      const twin = this.visiblePanes().find((p) => p !== pane && p.view === 'browse' && p.data && samePath(p.path, path));
      pane.startAt(path, twin);
      const opened = pane.open(path, { select, quiet: !!twin });
      if (!twin && !first) ready = Promise.race([opened, wait(150)]);
    } else pane.showHome();
    if (activate && ready) {
      this._next = tab.id;
      ready.then(() => { if (this._next === tab.id && this.sideOf(tab.id)) this.selectTab(tab.id); });
    } else if (activate) this.selectTab(tab.id);
    this.layoutChanged(); this.emit();
    return tab;
  }

  closeTab(id) {
    // Closing the only tab closes the window.
    if (this.tabs.length === 1) { if (inApp) this.closeWindow(); else this.tabs[0].pane.showHome(); return; }
    const side = this.sideOf(id);
    if (!side) return;
    const t = this._take(id);
    this.closedTabs.push(t.pane.view === 'browse' ? t.pane.path : null);
    this._settle();
  }

  /** Takes a tab out of its side; the one next to it comes to the front. */
  _take(id) {
    const g = this.groups[this.sideOf(id)], i = g.tabs.findIndex((t) => t.id === id);
    const [t] = g.tabs.splice(i, 1);
    if (g.active === id) g.active = g.tabs[Math.min(i, g.tabs.length - 1)]?.id ?? null;
    return t;
  }

  /** A side without tabs goes, and the other one gets the whole window. */
  _settle() {
    const { a, b } = this.groups;
    if (!a.tabs.length) { this.groups = { a: b, b: noTabs() }; this.side = 'a'; }
    if (!this.groups.b.tabs.length) this.side = 'a';
    for (const s of ['a', 'b']) this.groups[s].tabs.forEach((t) => { t.pane.side = s; });
    this.layoutChanged(); this.emit();
  }

  /** Puts a tab on a side, in front of the tab `before` or at the end. Moves it within its side too. */
  moveTab(id, side, before = null) {
    if (!this.sideOf(id) || before === id) return;
    const t = this._take(id), g = this.groups[side];
    const i = before ? g.tabs.findIndex((x) => x.id === before) : -1;
    g.tabs.splice(i < 0 ? g.tabs.length : i, 0, t);
    g.active = id; this.side = side; this._next = null;
    this._settle();
  }

  /** Splits the window with this tab on one side and the others on the other. */
  splitWith(id, side = 'b') {
    if (this.paneB) return this.moveTab(id, side);
    if (this.tabs.length === 1) this.toggleSplit();
    else if (side === 'b') this.moveTab(id, 'b');
    else {
      const t = this._take(id);
      this.groups = { a: { tabs: [t], active: id }, b: this.groups.a };
      this.side = 'a';
      this._settle();
    }
  }

  /** Opens what a tab shows in a window of its own. */
  tabInNewWindow(tab, cmd = 'newWindow', extra = {}) {
    const p = tab.pane;
    const path = p.view === 'browse' ? p.path : p.view === 'search' ? p.search?.base : null;
    native(cmd, { id: tab.id, path: path || null, view: path ? null : p.view, ...extra });
  }

  reopenTab() { if (this.closedTabs.length) this.newTab(this.closedTabs.pop()); }
  selectTab(id) {
    const side = this.sideOf(id);
    if (!side) return;
    this._next = null;
    this.groups[side].active = id; this.side = side;
    this.layoutChanged(); this.emit();
  }
  cycleTab(dir) {
    const { tabs, active } = this.groups[this.side];
    this.selectTab(tabs[(tabs.findIndex((t) => t.id === active) + dir + tabs.length) % tabs.length].id);
  }

  toggleSplit() {
    if (!this.paneB) { const p = this.pane; this.newTab(p.view === 'browse' ? p.path : null, { side: 'b' }); return; }
    // The tabs of the right side move over, except folders that are open on the left as well.
    const { a, b } = this.groups, front = this.tab;
    const twin = (t) => a.tabs.find((x) => t.pane.view === x.pane.view && (t.pane.view === 'home' || (t.pane.view === 'browse' && samePath(x.pane.path, t.pane.path))));
    a.active = (twin(front) || front).id;
    a.tabs.push(...b.tabs.filter((t) => !twin(t)));
    this.groups.b = noTabs();
    this._settle();
  }

  /** Shows a folder on the other side, splitting the window if it is not yet. */
  openOther(path) { if (this.otherPane) this.otherPane.open(path); else this.newTab(path, { side: 'b' }); }

  /** Open a folder in the active pane, a new tab, or the other pane. */
  go(path, { newTab = false, select = null } = {}) {
    if (newTab) return this.newTab(path, { select });
    return this.pane.open(path, { select });
  }

  _layoutChanged() {
    const save = (g) => [g.tabs.map((t) => (t.pane.view === 'browse' ? t.pane.path : null)), Math.max(0, g.tabs.findIndex((t) => t.id === g.active))];
    const [tabs, activeTab] = save(this.groups.a), [tabsB, activeTabB] = save(this.groups.b);
    this.setSettings({ tabs, activeTab, split: !!this.paneB, tabsB, activeTabB });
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

  /** What the sidebar lists as recent: pinned folders and drives are there already. */
  isRecent(r) { return !!parentPath(r.p) && !this.isPinned(r.p); }
  noteVisit(path) {
    this.settings.recents = visit(this.settings.recents, path, (r) => this.isRecent(r));
    this.markDirty('recents');
    this._save();
  }

  /* ---------------------------------- drives -------------------------------- */

  /** Notices drives that were plugged in or pulled out. The letters are asked often, the drives
      themselves only when those change, and now and then for the free space and memory cards. */
  async checkDrives(now = false) {
    try {
      const { letters } = await get('/api/drives/letters');
      const at = Date.now();
      // A new drive can take a few seconds before it answers.
      if (letters !== this._letters) { if (this._letters !== undefined) this._drivesUntil = at + 12000; this._letters = letters; now = true; }
      if (!now && at > (this._drivesUntil || 0) && at - this._drivesAt < 20000) return;
      this._drivesAt = at;
      const { drives } = await get('/api/places');
      if (JSON.stringify(drives) === JSON.stringify(this.drives)) return;
      // Another stick may get the same letter: forget the folders of the one that left.
      const gone = this.drives.filter((d) => !drives.some((x) => x.mount === d.mount));
      for (const p of [...this.tree.kids.keys()]) if (gone.some((d) => isInside(p, d.mount))) this.tree.kids.delete(p);
      this.drives = drives;
      this.emit();
    } catch (_) { /* server restarting */ }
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

  /** `anchor` is the button a menu belongs to: pressing it again closes the menu. */
  showMenu(x, y, items, opts = {}) {
    if (this.closeMenuOf(opts.anchor)) return;
    this.menu = { x, y, items, ...opts }; this.emit();
  }
  closeMenuOf(anchor) { const mine = !!anchor && this.menu?.anchor === anchor; if (mine) this.closeMenu(); return mine; }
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
