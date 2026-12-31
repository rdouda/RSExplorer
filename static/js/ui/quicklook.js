import { html, useEffect, useRef, useState } from '/vendor/preact.js';
import { app } from '../state/app.js';
import { useEmit } from '../lib/store.js';
import { rawUrl } from '../lib/api.js';
import { Icon, EntryIcon, typeName, previewKind } from '../lib/icons.js';
import { cls, fmtBytes, fmtDate, fmtDuration, parentPath, samePath } from '../lib/util.js';
import { Preview } from './preview.js';
import { canEdit, openEditor } from './editor.js';
import { useTabsClose } from './overlays.js';

const isMedia = (e) => ['video', 'audio'].includes(previewKind(e));

export function QuickLook() {
  useEmit(app);
  const q = app.quickLook;
  const [metaRaw, setMeta] = useState({});
  const ref = useRef(null);
  const pane = q?.pane;
  const all = q ? q.list || (pane.map.has(q.path) ? pane.order.map((p) => pane.map.get(p)) : [q.entry]) : [];
  // Opened as a video: step through videos. Opened with Space: step through everything.
  const kind = q?.play && q.entry ? previewKind(q.entry) : null;
  const list = all.filter((e) => !e.isDir && (!kind || previewKind(e) === kind));
  const e = q ? pane.map.get(q.path) || all.find((x) => x.path === q.path) || q.entry : null;
  const idx = e ? list.findIndex((x) => x.path === e.path) : -1;
  const meta = metaRaw.path === e?.path ? metaRaw : {};

  const step = (d) => {
    if (list.length < 2) return;
    const c = list[(idx + d + list.length) % list.length];
    app.quickLook = { ...q, path: c.path, entry: c };
    if (pane.map.has(c.path)) pane.selectOnly([c.path], true);
    app.emit();
  };
  const back = () => app.openQuickLook(pane, q.back.entry, { list: [q.back.entry], dir: q.back.dir, back: q.back.back });
  const outside = () => { app.closeQuickLook(); app.ops.open(e, { outside: true }); };

  useEffect(() => {
    if (!q) return;
    ref.current?.focus();
    const media = e && isMedia(e), archive = e && previewKind(e) === 'archive';
    const key = (ev) => {
      const done = () => { ev.preventDefault(); ev.stopPropagation(); };
      if (ev.key === 'Escape') { done(); if (!document.fullscreenElement) app.closeQuickLook(); }
      // The list inside an archive has its own keys, and buttons theirs.
      else if (archive || ((ev.key === 'Enter' || ev.key === ' ') && ev.target.closest?.('button, select'))) return;
      else if (ev.key.toLowerCase() === 'e' && ev.ctrlKey && canEdit(e)) { done(); openEditor(e); }
      else if (ev.key === ' ' && !media) { done(); app.closeQuickLook(); }
      else if (ev.key === 'ArrowDown' || (ev.key === 'ArrowRight' && !media)) { done(); step(1); }
      else if (ev.key === 'ArrowUp' || (ev.key === 'ArrowLeft' && !media)) { done(); step(-1); }
      else if (ev.key === 'Enter') { done(); outside(); }
      else if (ev.key === 'Delete' && !q.back) { done(); const p = e.path; if (list.length > 1) step(1); else app.closeQuickLook(); app.ops.remove([p]); }
    };
    window.addEventListener('keydown', key, true);
    return () => window.removeEventListener('keydown', key, true);
  }, [q?.path]);

  useTabsClose(!!q, () => app.closeQuickLook());

  // The next pictures are fetched ahead, so flipping through a folder never waits.
  useEffect(() => {
    if (!q || idx < 0) return;
    [1, -1].map((d) => list[idx + d]).filter((x) => x && previewKind(x) === 'image' && x.size < 40e6).forEach((x) => { new Image().src = rawUrl(x.path); });
  }, [q?.path]);

  if (!q || !e) return null;
  const media = isMedia(e);
  const facts = [typeName(e), fmtBytes(e.size), meta.w && `${meta.w} × ${meta.h}`, meta.duration && fmtDuration(meta.duration), fmtDate(e.mtime)].filter(Boolean).join('  ·  ');
  const shown = pane.view === 'browse' && samePath(pane.path, parentPath(e.path));
  return html`<div class="ql-scrim" onMouseDown=${(ev) => { if (ev.target === ev.currentTarget) app.closeQuickLook(); }}>
    <div class=${cls('ql', media && 'media')} ref=${ref} tabIndex="-1" role="dialog" aria-label=${`Preview of ${e.name}`}>
      <header class="ql-head">${q.back && html`<button class="tb" title=${`Back to ${q.back.entry.name}`} onClick=${back}><${Icon} n="back" /><span>Back to archive</span></button>`}<${EntryIcon} e=${e} size=${22} />
        <div class="ql-t"><b dir="auto">${e.name}</b><span>${facts}</span></div>
        ${list.length > 1 && html`<span class="ql-pos">${idx + 1} of ${list.length}</span>
          <button class="tb" title="Previous (↑)" aria-label="Previous" onClick=${() => step(-1)}><${Icon} n="chevL" /></button>
          <button class="tb" title="Next (↓)" aria-label="Next" onClick=${() => step(1)}><${Icon} n="chevR" /></button><span class="vsep"></span>`}
        ${canEdit(e) && html`<button class="btn sm" title="Edit this text (Ctrl+E)" onClick=${() => openEditor(e)}><${Icon} n="rename" size=${13} /> Edit</button>`}
        ${!shown && !q.back && html`<button class="tb" title="Show in folder" aria-label="Show in folder" onClick=${() => { app.closeQuickLook(); app.go(parentPath(e.path), { select: e.path }); }}><${Icon} n="folder" /></button>`}
        <button class="tb" title="Open in default program (Enter)" aria-label="Open in default program" onClick=${outside}><${Icon} n="external" /></button>
        <button class="tb" title="Close (Esc)" aria-label="Close" onClick=${() => app.closeQuickLook()}><${Icon} n="close" /></button>
      </header>
      <div class="ql-body"><${Preview} e=${e} large key=${e.path} onMeta=${(x) => setMeta((p) => ({ ...(p.path === e.path ? p : {}), path: e.path, ...x }))} /></div>
      <footer class="ql-foot">${media ? html`<span><kbd>Space</kbd> play or pause</span><span><kbd>←</kbd><kbd>→</kbd> 5 seconds</span>${list.length > 1 && html`<span><kbd>↑</kbd><kbd>↓</kbd> other files</span>`}<span><kbd>F</kbd> full screen</span>`
        : previewKind(e) === 'archive' ? html`<span><kbd>↑</kbd><kbd>↓</kbd> choose</span><span><kbd>Enter</kbd> open</span><span><kbd>Backspace</kbd> up</span>` : html`${list.length > 1 && html`<span><kbd>←</kbd><kbd>→</kbd> browse</span>`}<span><kbd>Space</kbd> close</span>`}${previewKind(e) !== 'archive' && html`<span><kbd>Enter</kbd> default program</span>`}<span><kbd>Esc</kbd> close</span></footer>
    </div>
  </div>`;
}
