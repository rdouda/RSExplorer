import { get, post, uploadFile } from '../lib/api.js';
import { media } from './media.js';
import { askDropPaths } from '../lib/native.js';
import { isArchive, previewKind } from '../lib/icons.js';
import { baseName, copyText, parentPath, plural, samePath, uid, volumeOf } from '../lib/util.js';

const names = (paths) => (paths.length === 1 ? `“${baseName(paths[0])}”` : plural(paths.length, 'item'));

export class Ops {
  constructor(app) { this.app = app; }

  get trashName() { return this.app.platform === 'windows' ? 'Recycle Bin' : 'Trash'; }

  /* ------------------------------- undo / redo ------------------------------ */

  pushUndo(entry) {
    const a = this.app;
    a.undoStack.push(entry);
    if (a.undoStack.length > 50) a.undoStack.shift();
    a.redoStack = [];
    a.emit();
  }

  async undo() {
    const a = this.app;
    const u = a.undoStack.pop();
    if (!u) return a.toast('Nothing to undo');
    try { await u.undo(); a.redoStack.push(u); a.toast(`Undid: ${u.label}`); }
    catch (e) { a.toast(`Could not undo: ${e.message}`, { kind: 'error' }); }
    this.afterChange();
  }

  async redo() {
    const a = this.app;
    const u = a.redoStack.pop();
    if (!u) return a.toast('Nothing to redo');
    try { await u.redo(); a.undoStack.push(u); a.toast(`Redid: ${u.label}`); }
    catch (e) { a.toast(`Could not redo: ${e.message}`, { kind: 'error' }); }
    this.afterChange();
  }

  async afterChange(dirs = []) {
    const a = this.app;
    await Promise.all(a.visiblePanes().map((p) => p.reload()));
    if (dirs.length) [...new Set(dirs)].forEach((d) => a.invalidateTree(d)); else a.invalidateTree();
    a.emit();
  }

  /* -------------------------------- clipboard ------------------------------- */

  copy(paths) {
    if (!paths.length) return;
    this.app.clipboard = { mode: 'copy', paths: [...paths] };
    this._share(paths, false);
    this.app.toast(`Copied ${names(paths)}`);
    this.app.emit();
  }
  cut(paths) {
    if (!paths.length) return;
    this.app.clipboard = { mode: 'cut', paths: [...paths] };
    this._share(paths, true);
    this.app.toast(`Cut ${names(paths)}`);
    this.app.emit();
  }
  async paste(pane = this.app.pane) {
    const dest = pane.cwd;
    if (!dest || pane.view !== 'browse') return this.app.toast('Open a folder to paste into');
    return this.pasteInto(dest, pane);
  }
  /** Pastes what is on the Windows clipboard: files from any program, or a copied picture. */
  async pasteInto(dest, pane = null) {
    const a = this.app;
    let cb = a.clipboard;
    try {
      const c = await get('/api/clipboard');
      if (c.kind === 'files') cb = { mode: c.cut ? 'cut' : 'copy', paths: c.paths };
      else if (c.kind === 'image') {
        const r = await post('/api/clipboard/save', { path: dest });
        this.pushUndo({ label: 'paste picture', undo: () => this._silentDelete([r.path]), redo: () => this.pasteInto(dest) });
        await this.afterChange([dest]);
        if (pane) { pane.selectOnly([r.path], true); pane.startRename(r.path); }
        return;
      } else cb = null;
    } catch (_) { /* not on Windows: use our own */ }
    if (!cb) { a.clipboard = null; a.emit(); return a.toast('There are no files on the clipboard'); }
    const move = cb.mode === 'cut';
    await this.transfer(cb.paths, dest, { move });
    if (move) { a.clipboard = null; this._share([], false); a.emit(); }
  }
  _share(paths, cut) { post('/api/clipboard', { paths, cut }).catch(() => {}); }
  isCut(path) { const cb = this.app.clipboard; return !!cb && cb.mode === 'cut' && cb.paths.includes(path); }

  /* --------------------------------- transfer ------------------------------- */

  async transfer(paths, dest, { move = false } = {}) {
    const a = this.app;
    paths = paths.filter((p) => !samePath(p, dest));
    if (move) paths = paths.filter((p) => !samePath(parentPath(p), dest));
    if (!paths.length) return a.toast(move ? 'Already in that folder' : 'Nothing to copy');
    try {
      const chk = await post('/api/fs/check', { paths, dest });
      let conflict = 'keep';
      if (chk.conflicts.length) {
        const choice = await a.openDialog({ kind: 'conflict', conflicts: chk.conflicts, move, dest });
        if (!choice) return;
        conflict = choice;
      }
      const { job, result } = await a.job(move ? '/api/fs/move' : '/api/fs/copy', { paths, dest, conflict });
      const results = result.results || [];
      if (job.error) a.toast(job.error, { kind: 'error' });
      await this.afterChange([dest, ...paths.map(parentPath)]);
      if (!results.length) return;
      const target = a.visiblePanes().find((p) => p.view === 'browse' && samePath(p.path, dest));
      if (target) target.selectOnly(results.map((r) => r.dst));
      const verb = move ? 'Moved' : 'Copied';
      a.toast(`${verb} ${names(results.map((r) => r.dst))}${job.state === 'cancelled' ? ' (cancelled)' : ''}`, {
        kind: 'ok', action: results.every((r) => r.merged) ? null : { label: 'Undo', run: () => this.undo() },
      });
      this.pushUndo({
        label: `${verb.toLowerCase()} ${names(results.map((r) => r.dst))}`,
        undo: () => (move ? this._moveBack(results) : this._silentDelete(results.map((r) => r.dst))),
        redo: () => this._silentTransfer(results.map((r) => r.src), dest, move),
      });
    } catch (e) { a.toast(e.message, { kind: 'error' }); }
  }

  async _silentTransfer(paths, dest, move) {
    await this.app.job(move ? '/api/fs/move' : '/api/fs/copy', { paths, dest, conflict: 'keep' }, { silent: true });
  }

  async _moveBack(results) {
    for (const r of results) {
      if (r.merged || !r.src) continue;
      const { result } = await this.app.job('/api/fs/move', { paths: [r.dst], dest: parentPath(r.src), conflict: 'keep' }, { silent: true });
      const back = result.results?.[0]?.dst;
      if (back && baseName(back) !== baseName(r.src)) {
        try { await post('/api/fs/rename', { path: back, newName: baseName(r.src) }); } catch (_) { /* name taken */ }
      }
    }
  }

  async _silentDelete(paths) {
    await this.app.job('/api/fs/delete', { paths, permanent: false }, { silent: true });
  }

  /** Drop handler: same drive moves, another drive copies; Ctrl/Shift override. */
  async drop(paths, dest, e) {
    const sameVol = paths.every((p) => volumeOf(p) === volumeOf(dest));
    const move = e.ctrlKey || e.metaKey ? false : e.shiftKey ? true : sameVol;
    await this.transfer(paths, dest, { move });
  }

  /** Files dragged in from another program. Copies, like a USB stick would; Shift moves. */
  dropFiles(e, dir) {
    const files = [...e.dataTransfer.files];
    this._drop = { files, dt: e.dataTransfer, move: e.shiftKey };
    if (files.length && askDropPaths(dir, files)) return;
    this.uploadDrop(e.dataTransfer, dir);
  }
  droppedFrom(dir, paths) {
    const d = this._drop; this._drop = null;
    if (paths.length) return this.transfer(paths, dir, { move: !!d?.move });
    // Dragged out of a web page: there is no file yet, only its contents.
    if (d?.files.length) this.uploadFiles(d.files, dir);
  }

  /* ---------------------------------- delete -------------------------------- */

  /** Resolves with the paths that are really gone. */
  async remove(paths, { permanent = false } = {}) {
    const a = this.app;
    if (!paths.length) return;
    if (permanent || a.settings.confirmDelete) {
      const ok = await a.confirm({
        title: permanent ? 'Delete permanently?' : `Move to ${this.trashName}?`,
        message: permanent
          ? `${names(paths)} will be deleted for good. This cannot be undone.`
          : `${names(paths)} will be moved to the ${this.trashName}.`,
        confirm: permanent ? 'Delete permanently' : `Move to ${this.trashName}`, danger: true,
      });
      if (!ok) return;
    }
    try {
      const { job, result } = await a.job('/api/fs/delete', { paths, permanent });
      const deleted = result.deleted || [];
      media.removed(deleted);
      if (job.error) a.toast(job.error, { kind: 'error' });
      await this.afterChange(paths.map(parentPath));
      if (!deleted.length) return [];
      a.toast(permanent ? `Deleted ${names(deleted)}` : `Moved ${names(deleted)} to the ${this.trashName}`, {
        kind: 'ok', action: permanent ? null : { label: 'Undo', run: () => this.undo() },
      });
      if (!permanent) {
        this.pushUndo({
          label: `delete ${names(deleted)}`,
          undo: async () => { await post('/api/fs/restore', { paths: deleted }); },
          redo: () => this._silentDelete(deleted),
        });
      }
      return deleted;
    } catch (e) { a.toast(e.message, { kind: 'error' }); }
  }

  /* ----------------------------- create and rename -------------------------- */

  async rename(path, newName) {
    const a = this.app;
    const old = baseName(path);
    if (!newName || newName === old) return null;
    try {
      const r = await post('/api/fs/rename', { path, newName });
      this.pushUndo({
        label: `rename “${old}”`,
        undo: () => post('/api/fs/rename', { path: r.path, newName: old }),
        redo: () => post('/api/fs/rename', { path, newName }),
      });
      await this.afterChange([parentPath(path)]);
      a.pane.selectOnly([r.path], true);
      return r.path;
    } catch (e) { a.toast(e.message, { kind: 'error' }); return null; }
  }

  async create(pane, kind, name) {
    const a = this.app;
    const dir = pane.view === 'browse' ? pane.path : null;
    if (!dir) return a.toast('Open a folder first');
    try {
      const r = await post(kind === 'folder' ? '/api/fs/new-folder' : '/api/fs/new-file', { path: dir, name, unique: true });
      this.pushUndo({
        label: `create “${baseName(r.path)}”`,
        undo: () => this._silentDelete([r.path]),
        redo: () => post(kind === 'folder' ? '/api/fs/new-folder' : '/api/fs/new-file', { path: dir, name: baseName(r.path) }),
      });
      await pane.reload();
      a.invalidateTree(dir);
      pane.selectOnly([r.path], true);
      pane.startRename(r.path);
    } catch (e) { a.toast(e.message, { kind: 'error' }); }
  }
  newFolder(pane = this.app.pane) { return this.create(pane, 'folder', 'New folder'); }
  newFile(pane = this.app.pane, name = 'New file.txt') { return this.create(pane, 'file', name); }

  /* ---------------------------------- archives ------------------------------ */

  async zip(paths, { name } = {}) {
    const a = this.app;
    if (!paths.length) return;
    try {
      const { job, result } = await a.job('/api/fs/zip', { paths, name, dest: parentPath(paths[0]) });
      if (job.state === 'error') return a.toast(job.error || 'Could not create the archive', { kind: 'error' });
      if (job.state === 'cancelled') return a.toast('Cancelled');
      await this.afterChange([parentPath(result.path)]);
      a.visiblePanes().find((p) => p.view === 'browse' && samePath(p.path, parentPath(result.path)))?.selectOnly([result.path], true);
      a.toast(`Created “${baseName(result.path)}”`, { kind: 'ok', action: { label: 'Undo', run: () => this.undo() } });
      this.pushUndo({ label: 'compress', undo: () => this._silentDelete([result.path]), redo: () => this.zip(paths, { name }) });
    } catch (e) { a.toast(e.message, { kind: 'error' }); }
  }

  /** Everything, into a folder next to the archive, or only the item called `inner`. */
  async extract(path, inner = null) {
    const a = this.app;
    try {
      const { job, result } = await a.job('/api/fs/extract', { path, inner });
      if (job.state === 'error') { a.toast(job.error || 'Could not extract', { kind: 'error' }); return this.afterChange([parentPath(path)]); }
      await this.afterChange([parentPath(path)]);
      a.toast(`Extracted to “${baseName(result.path)}”${result.skipped ? `. ${plural(result.skipped, 'unsafe entry', 'unsafe entries')} left out` : ''}`, { kind: 'ok', action: { label: inner ? 'Show' : 'Open', run: () => { a.closeQuickLook(); if (inner) a.go(parentPath(result.path), { select: result.path }); else a.go(result.path); } } });
      this.pushUndo({ label: 'extract', undo: () => this._silentDelete([result.path]), redo: () => this.extract(path, inner) });
    } catch (e) { a.toast(e.message, { kind: 'error' }); }
  }

  /** Opens a file that is inside an archive. `dir` is where to come back to. */
  async openInArchive(archive, item, dir) {
    const a = this.app, pane = a.quickLook?.pane || a.pane, back = a.quickLook?.back;
    try {
      const e = { ...await post('/api/archive/open', { path: archive.path, index: item.i }), temp: true };
      if (!a.quickLook) return;   // closed in the meantime
      if (['image', 'video', 'audio', 'pdf', 'archive', 'text', 'markdown', 'json', 'csv'].includes(previewKind(e))) a.openQuickLook(pane, e, { list: [e], back: { entry: archive, dir, back } });
      else await post('/api/open', { path: e.path });
    } catch (x) { a.toast(x.message, { kind: 'error' }); }
  }

  /* ------------------------------ labels and stars -------------------------- */

  async setLabel(paths, color) {
    try {
      await post('/api/labels', { paths, color: color || '' });
      this.app.visiblePanes().forEach((p) => p.reload());
    } catch (e) { this.app.toast(e.message, { kind: 'error' }); }
  }
  async toggleStar(entries) {
    const star = !entries.every((e) => e.star);
    try {
      await post('/api/labels', { paths: entries.map((e) => e.path), star });
      this.app.visiblePanes().forEach((p) => p.reload());
      this.app.toast(star ? `Starred ${names(entries.map((e) => e.path))}` : 'Removed star');
    } catch (e) { this.app.toast(e.message, { kind: 'error' }); }
  }

  /* ----------------------------------- open --------------------------------- */

  /** Opens like a double click. Media and PDFs play right here, instantly, unless `outside`. */
  async open(entry, { newTab = false, outside = false, pane = null, list = null } = {}) {
    if (entry.isDir) return this.app.go(entry.path, { newTab });
    if (!outside && this.app.settings.openInside && (['image', 'video', 'audio', 'pdf'].includes(previewKind(entry)) || (isArchive(entry) && !['iso', 'jar'].includes(entry.ext)))) {
      this.app.openQuickLook(pane || this.app.pane, entry, { play: true, list });
      post('/api/opened', { path: entry.path }).catch(() => {});
      return;
    }
    try { await post('/api/open', { path: entry.path }); } catch (e) { this.app.toast(e.message, { kind: 'error' }); }
  }
  async reveal(path) { try { await post('/api/reveal', { path }); } catch (e) { this.app.toast(e.message, { kind: 'error' }); } }
  async launch(kind, path) { try { await post('/api/launch', { path, kind }); } catch (e) { this.app.toast(e.message, { kind: 'error' }); } }
  async copyPath(entries, style = 'path') {
    const text = entries.map((e) => (style === 'name' ? e.name : style === 'uri' ? `file:///${e.path.replace(/\\/g, '/')}` : e.path)).join('\n');
    await copyText(text);
    this.app.toast(style === 'name' ? 'Name copied' : 'Path copied');
  }

  /* ----------------------------------- upload ------------------------------- */

  _localJob(title) {
    const a = this.app;
    const j = { id: uid('up'), local: true, kind: 'upload', title, state: 'running', done: 0, total: 0, bytesDone: 0, bytesTotal: 0, current: '' };
    a.localJobs = [...a.localJobs, j]; a.emit();
    return j;
  }

  async uploadFiles(files, dir, { conflict = 'keep' } = {}) {
    const a = this.app;
    if (!files.length) return;
    const job = this._localJob(files.length === 1 ? `Uploading “${files[0].name}”` : `Uploading ${files.length} files`);
    job.total = files.length; job.bytesTotal = files.reduce((n, f) => n + f.size, 0);
    let base = 0;
    for (const f of files) {
      job.current = f.name;
      try {
        await uploadFile(f, dir, { conflict, onProgress: (l) => { job.bytesDone = base + l; a.emit(); } });
      } catch (e) { a.toast(`${f.name}: ${e.message}`, { kind: 'error' }); }
      base += f.size; job.done++; job.bytesDone = base; a.emit();
    }
    job.state = 'done'; a.emit();
    a.toast(`Uploaded ${plural(files.length, 'file')}`, { kind: 'ok' });
    await this.afterChange([dir]);
  }

  /** Handles files and whole folders dropped from the operating system. */
  async uploadDrop(dt, dir) {
    const entries = [...(dt.items || [])].map((i) => i.webkitGetAsEntry?.()).filter(Boolean);
    if (!entries.length || entries.every((en) => en.isFile)) return this.uploadFiles([...dt.files], dir);
    const job = this._localJob('Uploading folder');
    const a = this.app;
    const walk = async (entry, into) => {
      if (entry.isFile) {
        const file = await new Promise((res, rej) => entry.file(res, rej));
        job.total++; job.current = file.name; a.emit();
        try { await uploadFile(file, into, { conflict: 'keep' }); } catch (e) { a.toast(`${file.name}: ${e.message}`, { kind: 'error' }); }
        job.done++; a.emit();
        return;
      }
      const made = await post('/api/fs/new-folder', { path: into, name: entry.name, unique: true });
      const reader = entry.createReader();
      let batch;
      do {
        batch = await new Promise((res, rej) => reader.readEntries(res, rej));
        for (const child of batch) await walk(child, made.path);
      } while (batch.length);
    };
    for (const en of entries) { try { await walk(en, dir); } catch (e) { a.toast(e.message, { kind: 'error' }); } }
    job.state = 'done'; a.emit();
    a.toast('Upload finished', { kind: 'ok' });
    await this.afterChange([dir]);
  }
}
