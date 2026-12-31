import { media, playable } from './media.js';
import { get } from '../lib/api.js';
import { app } from './app.js';
import { inApp, native } from '../lib/native.js';
import { baseName, parentPath, samePath } from '../lib/util.js';
import { STYLES } from '../lib/themes.js';
import { LABELS, isArchive, labelName, previewKind } from '../lib/icons.js';
import { canEdit, openEditor } from '../ui/editor.js';
import { BulkRenameDialog, PropertiesDialog, SettingsDialog, ShortcutsDialog, ZipNameDialog } from '../ui/dialogs.js';

/* Helpers ------------------------------------------------------------------ */
const P = () => app.pane;
const sel = () => P().selectedEntries();
const hasSel = () => sel().length > 0;
const inFolder = () => P().view === 'browse' && !!P().path;
const one = () => sel().length === 1;

/** Entries a command acts on: the selection. */
const targets = () => sel();

export const COMMANDS = [
  // navigation
  { id: 'back', title: 'Back', icon: 'back', keys: ['Alt+ArrowLeft'], enabled: () => P().canBack(), run: () => P().back() },
  { id: 'forward', title: 'Forward', icon: 'forward', keys: ['Alt+ArrowRight'], enabled: () => P().canForward(), run: () => P().forward() },
  { id: 'up', title: 'Up one level', icon: 'up', keys: ['Alt+ArrowUp', 'Backspace'], enabled: () => P().canUp(), run: () => P().up() },
  { id: 'home', title: 'Go to This PC', icon: 'home', keys: ['Alt+Home'], run: () => P().showHome() },
  { id: 'goHomeFolder', title: 'Go to your home folder', icon: 'home', run: () => app.home && P().open(app.home) },
  { id: 'refresh', title: 'Refresh', icon: 'refresh', keys: ['F5', 'Ctrl+R'], run: () => { P().reload(); app.invalidateTree(); } },
  { id: 'address', title: 'Edit address', icon: 'folder', keys: ['Ctrl+L', 'F4', 'Alt+D'], run: () => window.dispatchEvent(new CustomEvent('fx:focus-address')) },
  { id: 'filter', title: 'Filter this folder', icon: 'filter', keys: ['Ctrl+F'], run: () => window.dispatchEvent(new CustomEvent('fx:focus-filter')) },
  { id: 'palette', title: 'Search this PC', icon: 'search', keys: ['Ctrl+K', 'Ctrl+Shift+P'], run: () => app.openPalette() },
  { id: 'search', title: 'Search with filters…', icon: 'search', keys: ['Ctrl+Shift+F'], run: () => P().openSearch({}) },
  { id: 'searchContent', title: 'Search inside files…', icon: 'search', run: () => P().openSearch({ mode: 'content', base: P().cwd || app.home }) },
  { id: 'overview', title: 'Open Overview', icon: 'layers', run: () => P().showView('overview') },
  { id: 'storage', title: 'Open Storage analyzer', icon: 'pie', run: () => P().showView('usage', true, P().view === 'browse' ? P().path : null) },
  { id: 'cleanup', title: 'Open Cleanup (duplicates, empty folders)', icon: 'sparkles', run: () => P().showView('cleanup') },
  { id: 'bin', title: 'Open Recycle Bin', icon: 'trash', run: () => P().showView('bin') },

  // tabs and panes
  { id: 'newTab', title: 'New tab', icon: 'plus', keys: ['Ctrl+T', 'Alt+T'], run: () => app.newTab(P().view === 'browse' ? P().path : null) },
  { id: 'closeTab', title: 'Close tab', icon: 'close', keys: ['Ctrl+W', 'Alt+W'], run: () => app.closeTab(app.tab.id) },
  { id: 'reopenTab', title: 'Reopen closed tab', icon: 'undo', keys: ['Ctrl+Shift+T'], enabled: () => app.closedTabs.length > 0, run: () => app.reopenTab() },
  { id: 'nextTab', title: 'Next tab', keys: ['Ctrl+Tab', 'Alt+PageDown'], run: () => app.cycleTab(1) },
  { id: 'prevTab', title: 'Previous tab', keys: ['Ctrl+Shift+Tab', 'Alt+PageUp'], run: () => app.cycleTab(-1) },
  { id: 'split', title: 'Toggle split view', icon: 'split', keys: ['Ctrl+\\'], run: () => app.toggleSplit() },
  { id: 'switchPane', title: 'Switch side', icon: 'swap', keys: ['F6'], enabled: () => !!app.paneB, run: () => app.focusSide(app.side === 'a' ? 'b' : 'a') },
  { id: 'copyOther', title: 'Copy to the other side', icon: 'copy', keys: ['Shift+F5'], enabled: () => !!app.otherPane && hasSel() && app.otherPane.view === 'browse',
    run: () => app.ops.transfer(P().selectedPaths(), app.otherPane.path, { move: false }) },
  { id: 'moveOther', title: 'Move to the other side', icon: 'cut', keys: ['Shift+F6'], enabled: () => !!app.otherPane && hasSel() && app.otherPane.view === 'browse',
    run: () => app.ops.transfer(P().selectedPaths(), app.otherPane.path, { move: true }) },
  { id: 'openOther', title: 'Open folder on the other side', icon: 'split', enabled: inFolder, run: () => app.openOther(P().path) },
  { id: 'moveTab', title: 'Move tab to the other side', icon: 'swap', keys: ['Ctrl+Alt+ArrowRight', 'Ctrl+Alt+ArrowLeft'], run: () => app.splitWith(app.tab.id, app.paneB ? app.otherSide : 'b') },

  // opening
  { id: 'open', title: 'Open', icon: 'external', keys: ['Enter'], enabled: hasSel, run: () => { const t = targets(); if (t.length === 1) app.ops.open(t[0]); else t.filter((e) => e.isDir).forEach((e) => app.newTab(e.path, { activate: false })); } },
  { id: 'openTab', title: 'Open in new tab', icon: 'plus', keys: ['Ctrl+Enter'], enabled: () => sel().some((e) => e.isDir), run: () => targets().filter((e) => e.isDir).forEach((e, i) => app.newTab(e.path, { activate: i === 0 })) },
  { id: 'quickLook', title: 'Quick look', icon: 'eye', keys: ['Space'], enabled: () => P().items.length > 0, run: () => { const e = P().map.get(P().cursor) || sel()[0] || P().items[0]; if (e) app.openQuickLook(P(), e); } },
  { id: 'openOutside', title: 'Open in default program', icon: 'external', keys: ['Ctrl+Shift+Enter'], enabled: () => sel().some((e) => !e.isDir), run: () => targets().filter((e) => !e.isDir).forEach((e) => app.ops.open(e, { outside: true })) },
  { id: 'edit', title: 'Edit text', icon: 'rename', keys: ['Ctrl+E'], enabled: () => one() && canEdit(sel()[0]), run: () => openEditor(sel()[0]) },
  { id: 'openWith', title: 'Open with…', icon: 'app', enabled: () => one() && !sel()[0].isDir, run: () => app.ops.launch('with', sel()[0].path) },
  { id: 'runAdmin', title: 'Run as administrator', icon: 'shield', enabled: () => one() && ['exe', 'msi', 'bat', 'cmd', 'lnk'].includes(sel()[0].ext), run: () => app.ops.launch('admin', sel()[0].path) },
  { id: 'winMenu', title: 'More Windows options…', icon: 'windows', keys: ['Shift+F10'], enabled: () => inApp && (hasSel() || inFolder()), run: () => native('menu', { paths: hasSel() ? P().selectedPaths() : [P().path] }) },
  { id: 'reveal', title: 'Show in Windows Explorer', icon: 'folder', enabled: one, run: () => app.ops.reveal(sel()[0].path) },
  { id: 'terminal', title: 'Open terminal here', icon: 'terminal', enabled: () => inFolder() || one(), run: () => app.ops.launch('terminal', one() ? sel()[0].path : P().path) },
  { id: 'vscode', title: 'Open in VS Code', icon: 'code', enabled: () => inFolder() || one(), run: () => app.ops.launch('code', one() ? sel()[0].path : P().path) },
  { id: 'properties', title: 'Properties', icon: 'info', keys: ['Alt+Enter'], enabled: () => hasSel() || inFolder(), run: () => app.custom((close) => PropertiesDialog({ entries: hasSel() ? sel() : null, folder: P().path, close }), { width: 460 }) },

  // editing
  { id: 'selectAll', title: 'Select all', icon: 'checkSq', keys: ['Ctrl+A'], run: () => P().selectAll() },
  { id: 'invert', title: 'Invert selection', icon: 'checkSq', run: () => P().invertSelection() },
  { id: 'cut', title: 'Cut', icon: 'cut', keys: ['Ctrl+X'], enabled: hasSel, run: () => app.ops.cut(P().selectedPaths()) },
  { id: 'copy', title: 'Copy', icon: 'copy', keys: ['Ctrl+C'], enabled: hasSel, run: () => app.ops.copy(P().selectedPaths()) },
  { id: 'paste', title: 'Paste', icon: 'paste', keys: ['Ctrl+V'], enabled: inFolder, run: () => app.ops.paste(P()) },
  { id: 'copyPath', title: 'Copy path', icon: 'link', keys: ['Ctrl+Shift+C'], enabled: () => hasSel() || inFolder(), run: () => app.ops.copyPath(hasSel() ? sel() : [{ path: P().path, name: baseName(P().path) }]) },
  { id: 'rename', title: 'Rename', icon: 'rename', keys: ['F2'], enabled: one, run: () => P().startRename(sel()[0].path) },
  { id: 'bulkRename', title: 'Rename selected items…', icon: 'wand', enabled: () => sel().length > 1, run: () => app.custom((close) => BulkRenameDialog({ entries: sel(), close }), { width: 720 }) },
  { id: 'delete', title: 'Delete', icon: 'trash', keys: ['Delete'], enabled: hasSel, danger: true, run: () => app.ops.remove(P().selectedPaths()) },
  { id: 'deletePerm', title: 'Delete permanently', icon: 'trash', keys: ['Shift+Delete'], enabled: hasSel, danger: true, run: () => app.ops.remove(P().selectedPaths(), { permanent: true }) },
  { id: 'undo', title: 'Undo', icon: 'undo', keys: ['Ctrl+Z'], enabled: () => app.undoStack.length > 0, run: () => app.ops.undo() },
  { id: 'redo', title: 'Redo', icon: 'redo', keys: ['Ctrl+Y', 'Ctrl+Shift+Z'], enabled: () => app.redoStack.length > 0, run: () => app.ops.redo() },
  { id: 'newFolder', title: 'New folder', icon: 'folderPlus', keys: ['Ctrl+Shift+N'], enabled: inFolder, run: () => app.ops.newFolder(P()) },
  { id: 'newFile', title: 'New text file', icon: 'filePlus', keys: ['Ctrl+Alt+N'], enabled: inFolder, run: () => app.ops.newFile(P(), 'New file.txt') },
  { id: 'newMd', title: 'New Markdown file', icon: 'filePlus', enabled: inFolder, run: () => app.ops.newFile(P(), 'Untitled.md') },
  { id: 'zip', title: 'Compress to ZIP', icon: 'archive', enabled: hasSel, run: async () => {
    const t = targets();
    const name = await app.custom((close) => ZipNameDialog({ entries: t, close }), { width: 400 });
    if (name) app.ops.zip(t.map((e) => e.path), { name });
  } },
  { id: 'extract', title: 'Extract here', icon: 'extract', enabled: () => one() && isArchive(sel()[0]), run: () => app.ops.extract(sel()[0].path) },
  { id: 'star', title: 'Star / unstar', icon: 'star', enabled: hasSel, run: () => app.ops.toggleStar(targets()) },
  { id: 'pin', title: 'Pin folder to sidebar', icon: 'pin', keys: ['Ctrl+Shift+D'], enabled: () => (one() && sel()[0].isDir) || inFolder(),
    run: () => { const p = one() && sel()[0].isDir ? sel()[0].path : P().path; app.isPinned(p) ? app.unpin(p) : app.pin(p); } },
  { id: 'upload', title: 'Copy files here…', icon: 'upload', enabled: inFolder, run: () => window.dispatchEvent(new CustomEvent('fx:pick-upload')) },

  // view
  { id: 'toggleHidden', title: 'Show or hide hidden files', icon: 'eyeOff', keys: ['Ctrl+H'], run: () => app.setSettings({ showHidden: !app.settings.showHidden }) },
  { id: 'toggleSidebar', title: 'Toggle sidebar', icon: 'sidebar', keys: ['Ctrl+B'], run: () => app.setSettings({ sidebarOpen: !app.settings.sidebarOpen }) },
  { id: 'toggleDetails', title: 'Toggle details pane', icon: 'panelR', keys: ['Alt+P'], run: () => app.setSettings({ detailsOpen: !app.settings.detailsOpen }) },
  { id: 'viewDetails', title: 'View as details', icon: 'rows', keys: ['Ctrl+Shift+1'], run: () => P().setView('details') },
  { id: 'viewCompact', title: 'View as compact list', icon: 'list', keys: ['Ctrl+Shift+2'], run: () => P().setView('compact') },
  { id: 'viewGrid', title: 'View as icons', icon: 'grid', keys: ['Ctrl+Shift+3'], run: () => P().setView('grid') },
  ...Object.entries(STYLES).flatMap(([mode, list]) => list.map(([id, name]) => ({ id: `theme-${id}`, title: `Theme: ${name.toLowerCase()}`, icon: mode === 'dark' ? 'moon' : 'sun', run: () => app.setSettings({ theme: mode, [`${mode}Style`]: id }) }))),
  { id: 'themeSystem', title: 'Theme: follow system', icon: 'sun', run: () => app.setSettings({ theme: 'system' }) },
  { id: 'quit', title: 'Quit RSExplorer', icon: 'close', enabled: () => inApp, run: () => app.saveSettings().then(() => native('quit')) },
  { id: 'settings', title: 'Settings', icon: 'sliders', keys: ['Ctrl+,'], run: () => app.custom((close) => SettingsDialog({ close }), { width: 680 }) },
  { id: 'shortcuts', title: 'Keyboard shortcuts', icon: 'keyboard', keys: ['?', 'F1'], run: () => app.custom((close) => ShortcutsDialog({ close }), { width: 640 }) },
];

export const byId = Object.fromEntries(COMMANDS.map((c) => [c.id, c]));
export const isEnabled = (c) => { try { return c.enabled ? !!c.enabled() : true; } catch (_) { return false; } };
export const runCommand = (id) => { const c = byId[id]; if (c && isEnabled(c)) c.run(); };

/** `Ctrl+Shift+N`-style description of a keyboard event. */
export function combo(e) {
  const k = e.key;
  if (['Control', 'Shift', 'Alt', 'Meta'].includes(k)) return '';
  const name = k === ' ' ? 'Space' : k.length === 1 ? k.toUpperCase() : k;
  const parts = [];
  if (e.ctrlKey || e.metaKey) parts.push('Ctrl');
  if (e.altKey) parts.push('Alt');
  if (e.shiftKey && (k.length > 1 || /[a-z0-9]/i.test(k))) parts.push('Shift');
  parts.push(name);
  return parts.join('+');
}

const keyMap = new Map();
for (const c of COMMANDS) for (const k of c.keys || []) keyMap.set(k, c);

export const prettyKey = (k) => k.replace('Ctrl', navigator.platform.includes('Mac') ? '⌘' : 'Ctrl').replace('ArrowLeft', '←').replace('ArrowRight', '→').replace('ArrowUp', '↑').replace('ArrowDown', '↓').replace('Delete', 'Del');
export const shortcutOf = (id) => { const k = byId[id]?.keys?.[0]; return k ? prettyKey(k) : ''; };

/* Keyboard -------------------------------------------------------------------*/

export function handleKey(e) {
  if (app.dialogs.length || app.palette || app.quickLook || app.editor || e.defaultPrevented) return;
  const t = document.activeElement;
  const typing = t && (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.isContentEditable);
  const c = combo(e);
  if (!c) return;

  if (typing) {
    if (c === 'Ctrl+K' || c === 'Ctrl+Shift+P') { e.preventDefault(); app.openPalette(); }
    return;
  }

  const cmd = keyMap.get(c);
  if (cmd) {
    if (isEnabled(cmd)) {
      // Text selected in a preview is what Ctrl+C should copy.
      if (c === 'Ctrl+C' && String(window.getSelection())) return;
      e.preventDefault(); cmd.run();
    }
    else if (['Backspace', 'Delete', 'Enter', 'Space', 'F2'].includes(c)) e.preventDefault();
    return;
  }

  const p = app.pane;
  const grid = p.viewMode === 'grid';
  const cols = Math.max(1, p.cols);
  const nav = (delta, extend = false) => { e.preventDefault(); p.moveCursor(delta, { extend }); };
  switch (c) {
    case 'ArrowDown': return nav(grid ? cols : 1);
    case 'ArrowUp': return nav(grid ? -cols : -1);
    case 'Shift+ArrowDown': return nav(grid ? cols : 1, true);
    case 'Shift+ArrowUp': return nav(grid ? -cols : -1, true);
    case 'ArrowRight': if (grid) return nav(1); break;
    case 'ArrowLeft': if (grid) return nav(-1); break;
    case 'Shift+ArrowRight': if (grid) return nav(1, true); break;
    case 'Shift+ArrowLeft': if (grid) return nav(-1, true); break;
    case 'PageDown': return nav((grid ? cols : 1) * 10);
    case 'PageUp': return nav(-(grid ? cols : 1) * 10);
    case 'Home': e.preventDefault(); return p.cursorTo('home');
    case 'End': e.preventDefault(); return p.cursorTo('end');
    case 'Shift+Home': e.preventDefault(); return p.cursorTo('home', { extend: true });
    case 'Shift+End': e.preventDefault(); return p.cursorTo('end', { extend: true });
    case 'Escape':
      app.closeMenu();
      if (p.sel.size) p.clearSel(); else if (p.filter) p.setFilter('');
      return;
    default:
  }
  if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey && e.key !== ' ' && p.view !== 'home') p.typeahead(e.key);
}

/* Context menus ---------------------------------------------------------------*/

const item = (id, over = {}) => {
  const c = byId[id];
  return { label: c.title, icon: c.icon, shortcut: shortcutOf(id), disabled: !isEnabled(c), danger: c.danger, onClick: c.run, ...over };
};
const SEP = { type: 'sep' };

function labelMenu(entries) {
  const paths = entries.map((e) => e.path);
  const cur = entries.every((e) => e.label === entries[0].label) ? entries[0].label : null;
  return [
    ...LABELS.map((c) => ({ label: labelName(c), swatch: c, check: cur === c, onClick: () => app.ops.setLabel(paths, c) })),
    SEP,
    { label: 'No label', icon: 'close', onClick: () => app.ops.setLabel(paths, '') },
  ];
}

/** The music in a folder, or its videos if it has no music. */
async function playFolder(path) {
  try {
    const { entries } = await get('/api/browse', { path });
    const of = (kind) => entries.filter((e) => !e.isDir && previewKind(e) === kind);
    const list = of('audio').length ? of('audio') : of('video');
    if (list.length) media.start(list); else app.toast('There is no music or video in this folder');
  } catch (e) { app.toast(e.message, { kind: 'error' }); }
}

export function entryMenu(entries) {
  const pane = app.pane;
  const single = entries.length === 1 ? entries[0] : null;
  const allStarred = entries.every((e) => e.star);
  const items = [];
  items.push(item('open'));
  if (single && !single.isDir) items.push(item('openOutside'), item('openWith'));
  if (single && isEnabled(byId.edit)) items.push(item('edit'));
  if (single && isEnabled(byId.runAdmin)) items.push(item('runAdmin'));
  if (entries.some((e) => e.isDir)) items.push(item('openTab'));
  if (single && !single.isDir) items.push(item('quickLook', { label: 'Quick look' }));
  if (entries.some(playable)) items.push({ label: 'Play next', icon: 'next', onClick: () => media.playNext(entries) }, { label: 'Add to queue', icon: 'list', onClick: () => media.addToQueue(entries) });
  if (single?.isDir) items.push({ label: 'Play folder', icon: 'play', onClick: () => playFolder(single.path) });
  if (single?.isDir) items.push(item('openOther', { label: app.paneB ? 'Open on the other side' : 'Open in split view', disabled: false, onClick: () => app.openOther(single.path) }));
  items.push(SEP, item('cut'), item('copy'), ...(single?.isDir ? [item('paste', { disabled: false, onClick: () => app.ops.pasteInto(single.path), label: 'Paste into folder' })] : []));
  if (app.otherPane?.view === 'browse') items.push(item('copyOther', { label: 'Copy to the other side' }), item('moveOther', { label: 'Move to the other side' }));
  items.push(item('copyPath'), SEP);
  items.push(item('rename'));
  if (entries.length > 1) items.push(item('bulkRename'));
  items.push(item('delete', { label: `Move to ${app.ops.trashName}` }));
  items.push(SEP);
  items.push({ label: allStarred ? 'Remove star' : 'Add star', icon: 'star', onClick: () => app.ops.toggleStar(entries) });
  items.push({ label: 'Label', icon: 'tag', submenu: labelMenu(entries) });
  if (single?.isDir) items.push({ label: app.isPinned(single.path) ? 'Unpin from sidebar' : 'Pin to sidebar', icon: 'pin', onClick: () => (app.isPinned(single.path) ? app.unpin(single.path) : app.pin(single.path)) });
  items.push(SEP);
  items.push(item('zip'));
  if (single && isArchive(single)) items.push(item('extract'));
  if (single?.isDir) {
    items.push(item('terminal', { label: 'Open terminal here' }), item('vscode'));
    items.push({ label: 'What takes the space?', icon: 'pie', onClick: () => pane.showView('usage', true, single.path) });
  }
  items.push(item('winMenu', { disabled: !inApp }), SEP, item('properties'));
  if (pane.view === 'search' || pane.view === 'overview') {
    items.splice(1, 0, { label: 'Show in folder', icon: 'folder', onClick: () => app.go(parentPath(single?.path || entries[0].path), { select: entries[0].path }) });
  }
  return items;
}

export function backgroundMenu() {
  const pane = app.pane;
  const sortItems = ['name', 'mtime', 'size', 'type', 'ctime'].map((k) => ({
    label: { name: 'Name', mtime: 'Date modified', size: 'Size', type: 'Type', ctime: 'Date created' }[k],
    check: pane.sortKey === k, onClick: () => pane.setSort(k, false),
  }));
  const groupItems = ['none', 'type', 'mtime', 'size', 'name'].map((g) => ({
    label: { none: 'None', type: 'Type', mtime: 'Date modified', size: 'Size', name: 'Name' }[g], check: pane.groupBy === g, onClick: () => pane.setGroup(g),
  }));
  return [
    item('paste'),
    { label: 'New', icon: 'plus', submenu: [item('newFolder'), item('newFile'), item('newMd')], disabled: !inFolder() },
    SEP,
    { label: 'Sort by', icon: 'sort', submenu: [...sortItems, SEP, { label: 'Ascending', check: pane.sortDir > 0, onClick: () => pane.setSortDir(1) }, { label: 'Descending', check: pane.sortDir < 0, onClick: () => pane.setSortDir(-1) }] },
    { label: 'Group by', icon: 'layers', submenu: groupItems },
    { label: 'View', icon: 'grid', submenu: [item('viewDetails', { check: pane.viewMode === 'details' }), item('viewCompact', { check: pane.viewMode === 'compact' }), item('viewGrid', { check: pane.viewMode === 'grid' })] },
    item('toggleHidden', { label: app.settings.showHidden ? 'Hide hidden files' : 'Show hidden files' }),
    SEP,
    item('selectAll'), item('refresh'), item('upload'),
    SEP,
    item('terminal'), item('winMenu', { disabled: !inApp }), item('properties', { label: 'Folder properties' }),
  ];
}

export function folderNodeMenu(path, name, { pinned = false, root = false } = {}) {
  return [
    { label: 'Open', icon: 'folder', onClick: () => app.go(path) },
    { label: 'Open in new tab', icon: 'plus', onClick: () => app.newTab(path, { activate: false }) },
    { label: app.paneB ? 'Open on the other side' : 'Open in split view', icon: 'split', onClick: () => app.openOther(path) },
    SEP,
    pinned ? { label: 'Unpin from sidebar', icon: 'pin', onClick: () => app.unpin(path) } : { label: 'Pin to sidebar', icon: 'pin', onClick: () => app.pin(path, name) },
    { label: 'Storage breakdown', icon: 'pie', onClick: () => app.pane.showView('usage', true, path) },
    { label: 'Open terminal here', icon: 'terminal', onClick: () => app.ops.launch('terminal', path) },
    { label: 'Copy path', icon: 'link', onClick: () => app.ops.copyPath([{ path, name }]) },
    ...(root ? [] : [SEP, { label: 'Paste into folder', icon: 'paste', onClick: () => app.ops.pasteInto(path) }]),
  ];
}

export { samePath };

window.__run = runCommand; // debugging hook, like window.__app
