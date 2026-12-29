import { html, useEffect, useRef } from '/vendor/preact.js';
import { app } from '../state/app.js';
import { useEmit } from '../lib/store.js';
import { rawUrl } from '../lib/api.js';
import { Icon, EntryIcon, typeName } from '../lib/icons.js';
import { fmtBytes, fmtDate } from '../lib/util.js';
import { Preview } from './preview.js';
import { useState } from '/vendor/preact.js';

export function QuickLook() {
  useEmit(app);
  const q = app.quickLook;
  const [metaRaw, setMeta] = useState({});
  const ref = useRef(null);
  const pane = q?.pane;
  const list = pane ? pane.items.filter((e) => !e.isDir) : [];
  const e = pane?.map.get(q?.path) || list.find((x) => x.path === q?.path);
  const idx = e ? pane.items.indexOf(e) : -1;
  const meta = metaRaw.path === e?.path ? metaRaw : {};

  const step = (d) => {
    if (!pane) return;
    let i = idx;
    for (let n = 0; n < pane.items.length; n++) {
      i = (i + d + pane.items.length) % pane.items.length;
      const c = pane.items[i];
      if (!c.isDir) { app.quickLook = { pane, path: c.path }; pane.selectOnly([c.path], true); app.emit(); return; }
    }
  };
  useEffect(() => {
    if (!q) return;
    ref.current?.focus();
    const key = (ev) => {
      if (ev.key === 'Escape' || ev.key === ' ') { ev.preventDefault(); ev.stopPropagation(); if (ev.key === ' ' && /^(VIDEO|AUDIO|BUTTON|INPUT)$/.test(document.activeElement?.tagName) && document.activeElement?.tagName !== 'BUTTON') return; app.closeQuickLook(); }
      else if (ev.key === 'ArrowRight' || ev.key === 'ArrowDown') { ev.preventDefault(); step(1); }
      else if (ev.key === 'ArrowLeft' || ev.key === 'ArrowUp') { ev.preventDefault(); step(-1); }
      else if (ev.key === 'Enter') { ev.preventDefault(); app.closeQuickLook(); app.ops.open(e); }
    };
    window.addEventListener('keydown', key, true);
    return () => window.removeEventListener('keydown', key, true);
  }, [q?.path]);
  if (!q || !e) return null;
  return html`<div class="ql-scrim" onMouseDown=${(ev) => { if (ev.target === ev.currentTarget) app.closeQuickLook(); }}>
    <div class="ql" ref=${ref} tabIndex="-1" role="dialog" aria-label=${`Preview of ${e.name}`}>
      <header class="ql-head"><${EntryIcon} e=${e} size=${22} />
        <div class="ql-t"><b dir="auto">${e.name}</b>
          <span>${typeName(e)}${e.isDir ? '' : `  ·  ${fmtBytes(e.size)}`}${meta.w ? `  ·  ${meta.w} × ${meta.h}` : ''}  ·  ${fmtDate(e.mtime)}</span></div>
        <span class="ql-pos">${list.length > 1 ? `${list.findIndex((x) => x.path === e.path) + 1} of ${list.length}` : ''}</span>
        <button class="tb" title="Previous (←)" aria-label="Previous" onClick=${() => step(-1)}><${Icon} n="chevL" /></button>
        <button class="tb" title="Next (→)" aria-label="Next" onClick=${() => step(1)}><${Icon} n="chevR" /></button>
        <span class="vsep"></span>
        <button class="tb" title="Open with default app (Enter)" aria-label="Open" onClick=${() => { app.closeQuickLook(); app.ops.open(e); }}><${Icon} n="external" /></button>
        <a class="tb" title="Download" aria-label="Download" href=${rawUrl(e.path, true)} download><${Icon} n="download" /></a>
        <button class="tb" title="Close (Esc)" aria-label="Close" onClick=${() => app.closeQuickLook()}><${Icon} n="close" /></button>
      </header>
      <div class="ql-body"><${Preview} e=${e} large key=${e.path} onMeta=${(x) => setMeta((p) => ({ ...(p.path === e.path ? p : {}), path: e.path, ...x }))} /></div>
      <footer class="ql-foot"><span><kbd>←</kbd><kbd>→</kbd> browse</span><span><kbd>Space</kbd> or <kbd>Esc</kbd> close</span><span><kbd>Enter</kbd> open</span></footer>
    </div>
  </div>`;
}
