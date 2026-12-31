import { html, useEffect, useLayoutEffect, useRef, useState } from '/vendor/preact.js';
import { app } from '../state/app.js';
import { useEmit } from '../lib/store.js';
import { Icon, FolderIcon } from '../lib/icons.js';
import { cls, fmtBytes, fmtDate, plural, baseName } from '../lib/util.js';

/* ---------------------------------- context menu ---------------------------------- */

/** `keys` is true for the one menu the keyboard acts on; `back` returns to the parent. */
function MenuList({ items, onRun, depth = 0, keys = true, back }) {
  const [open, setOpen] = useState(null);
  const [active, setActive] = useState(-1);
  const [inSub, setInSub] = useState(false);
  const box = useRef(null);
  // A menu scrolls when it is long, which would clip a submenu placed inside it. So submenus
  // are placed on the screen: beside their item, on whichever side has room.
  useLayoutEffect(() => {
    const el = box.current;
    if (!depth || !el) return;
    const item = el.parentElement.getBoundingClientRect(), w = el.offsetWidth, h = el.offsetHeight;
    const right = item.right + 2, left = item.left - w - 2;
    el.style.left = `${right + w <= innerWidth - 8 ? right : Math.max(8, left)}px`;
    el.style.top = `${Math.max(8, Math.min(item.top - 6, innerHeight - h - 8))}px`;
    el.style.visibility = 'visible';
  }, []);
  useLayoutEffect(() => { if (depth && keys && active < 0) setActive(real[0] ?? -1); }, [keys]);
  const run = (it) => { if (it.disabled || it.submenu) return; onRun(it); };
  const real = items.map((it, i) => (it.type === 'sep' || it.header ? -1 : i)).filter((i) => i >= 0);
  const key = (e) => {
    const k = e.key;
    if (k === 'ArrowDown' || k === 'ArrowUp') {
      e.preventDefault(); e.stopPropagation();
      const at = real.indexOf(active);
      const next = real[(at + (k === 'ArrowDown' ? 1 : -1) + real.length) % real.length];
      setActive(next);
    } else if (k === 'Enter' || k === 'ArrowRight') {
      const it = items[active];
      if (!it) return;
      e.preventDefault(); e.stopPropagation();
      if (it.submenu && !it.disabled) { setOpen(active); setInSub(true); } else if (k === 'Enter') run(it);
    } else if (k === 'ArrowLeft' && depth > 0) { e.preventDefault(); e.stopPropagation(); back(); }
  };
  // Before the next paint, so quick key presses never meet an outdated handler.
  useLayoutEffect(() => {
    if (!keys || inSub) return;
    window.addEventListener('keydown', key, true);
    return () => window.removeEventListener('keydown', key, true);
  });
  return html`<div class=${cls('menu', depth > 0 && 'sub')} role="menu" ref=${box} onContextMenu=${(e) => e.preventDefault()} onScroll=${(e) => { if (e.target === box.current) setOpen(null); }}>
    ${items.map((it, i) => {
      if (it.type === 'sep') return html`<div class="m-sep" role="separator"></div>`;
      if (it.header) return html`<div class="m-head">${it.label}</div>`;
      const body = html`${it.swatch ? html`<span class="m-sw" style=${{ background: `var(--lbl-${it.swatch})` }}></span>`
        : it.folder ? html`<${FolderIcon} size=${16} />` : it.icon ? html`<${Icon} n=${it.icon} size=${15} class="m-i" />` : html`<span class="m-i"></span>`}
        <span class="m-l">${it.label}</span>
        ${it.check && html`<${Icon} n="check" size=${13} class="m-ck" />`}
        ${it.shortcut && html`<kbd>${it.shortcut}</kbd>`}
        ${it.submenu && html`<${Icon} n="chevR" size=${12} class="m-sub" />`}`;
      const c = cls('m-item', it.disabled && 'dis', it.danger && 'danger', (active === i || open === i) && 'on');
      const sub = open === i && it.submenu && html`<${MenuList} items=${it.submenu} onRun=${onRun} depth=${depth + 1} keys=${inSub} back=${() => { setInSub(false); setOpen(null); }} />`;
      return it.href && !it.disabled
        ? html`<a class=${c} role="menuitem" href=${it.href} download onMouseEnter=${() => { setActive(i); setOpen(null); }} onClick=${() => onRun({ onClick: null })}>${body}</a>`
        : html`<div class=${c} role="menuitem" aria-disabled=${!!it.disabled} onMouseEnter=${() => { setActive(i); setInSub(false); setOpen(it.submenu && !it.disabled ? i : null); }} onClick=${(e) => { e.stopPropagation(); run(it); }}>${body}${sub}</div>`;
    })}
  </div>`;
}

export function ContextMenu() {
  useEmit(app);
  const m = app.menu;
  const ref = useRef(null);
  const [pos, setPos] = useState({ x: -999, y: -999 });
  useLayoutEffect(() => {
    if (!m || !ref.current) return;
    const r = ref.current.getBoundingClientRect();
    setPos({ x: Math.max(8, Math.min(m.x, innerWidth - r.width - 8)), y: Math.max(8, Math.min(m.y, innerHeight - r.height - 8)) });
  }, [m]);
  useEffect(() => {
    if (!m) return;
    // The button that opened it closes it by itself, with its click.
    const down = (e) => { if (!ref.current?.contains(e.target) && !m.anchor?.contains(e.target)) app.closeMenu(); };
    const esc = (e) => { if (e.key === 'Escape') { e.stopPropagation(); app.closeMenu(); } };
    const close = () => app.closeMenu();
    window.addEventListener('mousedown', down, true);
    window.addEventListener('keydown', esc, true);
    window.addEventListener('blur', close);
    window.addEventListener('resize', close);
    return () => { window.removeEventListener('mousedown', down, true); window.removeEventListener('keydown', esc, true); window.removeEventListener('blur', close); window.removeEventListener('resize', close); };
  }, [m]);
  if (!m) return null;
  const onRun = (it) => { app.closeMenu(); if (it.onClick) setTimeout(() => it.onClick(), 0); };
  return html`<div class="menu-host" ref=${ref} style=${{ left: `${pos.x}px`, top: `${pos.y}px`, maxHeight: m.maxHeight ? `${m.maxHeight}px` : 'calc(100vh - 16px)' }}>
    <${MenuList} items=${m.items} onRun=${onRun} /></div>`;
}

/** The tabs stay in reach above a large window like the editor. Pressing one leaves that window. */
export function useTabsClose(on, close) {
  useEffect(() => {
    if (!on) return;
    const down = (e) => { if (e.target.closest?.('.tabs')) close(); };
    window.addEventListener('mousedown', down, true);
    return () => window.removeEventListener('mousedown', down, true);
  }, [on]);
}

/* ------------------------------------- toasts ------------------------------------- */

export function Toasts() {
  useEmit(app);
  return html`<div class="toasts" role="status" aria-live="polite">
    ${app.toasts.map((t) => html`<div key=${t.id} class=${cls('toast', t.kind)}>
      <${Icon} n=${t.kind === 'error' ? 'alert' : t.kind === 'ok' ? 'check' : 'info'} size=${15} />
      <span class="t-msg">${t.message}</span>
      ${t.action && html`<button class="t-act" onClick=${() => { app.dismissToast(t.id); t.action.run(); }}>${t.action.label}</button>`}
      <button class="t-x" aria-label="Dismiss" onClick=${() => app.dismissToast(t.id)}><${Icon} n="close" size=${12} /></button>
    </div>`)}
  </div>`;
}

/* ------------------------------------- dialogs ------------------------------------ */

export function DialogFrame({ title, icon, children, foot, close, wide, sub }) {
  return html`<div class="dlg-in">
    <div class="dlg-head">${icon && html`<${Icon} n=${icon} size=${18} />`}<div><h2>${title}</h2>${sub && html`<p class="dlg-sub">${sub}</p>`}</div>
      <button class="tb x" aria-label="Close" onClick=${() => close(null)}><${Icon} n="close" /></button></div>
    <div class="dlg-body">${children}</div>
    ${foot && html`<div class="dlg-foot">${foot}</div>`}
  </div>`;
}

function Confirm({ d, close }) {
  const ok = useRef(null);
  useEffect(() => ok.current?.focus(), []);
  return html`<${DialogFrame} title=${d.title} icon=${d.danger ? 'alert' : 'info'} close=${() => close(false)}
    foot=${html`<button class="btn" onClick=${() => close(false)}>${d.cancel || 'Cancel'}</button>
      <button ref=${ok} class=${cls('btn', d.danger ? 'danger' : 'primary')} onClick=${() => close(true)}>${d.confirm || 'OK'}</button>`}>
    <p class="dlg-msg">${d.message}</p></${DialogFrame}>`;
}

function Prompt({ d, close }) {
  const [v, setV] = useState(d.value || '');
  const ref = useRef(null);
  const err = d.validate ? d.validate(v) : null;
  useEffect(() => { const el = ref.current; if (!el) return; el.focus(); el.setSelectionRange(0, d.selectTo ?? v.length); }, []);
  const go = () => { if (!err && v.trim()) close(v.trim()); };
  return html`<${DialogFrame} title=${d.title} icon=${d.icon} close=${close}
    foot=${html`<button class="btn" onClick=${() => close(null)}>Cancel</button><button class="btn primary" disabled=${!!err || !v.trim()} onClick=${go}>${d.confirm || 'OK'}</button>`}>
    ${d.label && html`<label class="fld-l" for="prompt-in">${d.label}</label>`}
    <input id="prompt-in" ref=${ref} class="fld" value=${v} spellcheck="false" onInput=${(e) => setV(e.currentTarget.value)} onKeyDown=${(e) => { if (e.key === 'Enter') go(); }} />
    ${err && html`<p class="fld-err">${err}</p>`}
  </${DialogFrame}>`;
}

function Conflict({ d, close }) {
  const first = useRef(null);
  useEffect(() => first.current?.focus(), []);
  const n = d.conflicts.length;
  return html`<${DialogFrame} title=${`${d.move ? 'Move' : 'Copy'}: ${n === 1 ? 'an item with this name already exists' : `${n} items already exist`}`} icon="alert" close=${() => close(null)}
    sub=${`in ${baseName(d.dest) || d.dest}`}
    foot=${html`<button class="btn" onClick=${() => close(null)}>Cancel</button>
      <button class="btn" onClick=${() => close('skip')}>Skip</button>
      <button class="btn" onClick=${() => close('replace')}>Replace</button>
      <button ref=${first} class="btn primary" onClick=${() => close('keep')}>Keep both</button>`}>
    <ul class="conf-list">
      ${d.conflicts.slice(0, 6).map((c) => html`<li><${Icon} n=${c.srcIsDir ? 'folder' : 'file'} size=${16} /><b dir="auto">${c.name}</b>
        <span>${c.dstIsDir ? '' : `Existing: ${fmtBytes(c.dstSize)}, ${fmtDate(c.dstMtime)}`}</span>
        <span>${c.srcIsDir ? '' : `New: ${fmtBytes(c.srcSize)}, ${fmtDate(c.srcMtime)}`}${!c.srcIsDir && c.srcMtime > c.dstMtime ? ' (newer)' : !c.srcIsDir && c.srcMtime < c.dstMtime ? ' (older)' : ''}</span></li>`)}
      ${n > 6 && html`<li class="more">and ${n - 6} more…</li>`}
    </ul>
    <p class="dlg-msg small">Choose what to do with all conflicting items.</p>
  </${DialogFrame}>`;
}

export function DialogHost() {
  useEmit(app);
  const top = app.dialogs[app.dialogs.length - 1];
  const ref = useRef(null);
  useEffect(() => {
    if (!top) return;
    const prev = document.activeElement;
    const key = (e) => {
      if (e.key === 'Escape') { e.stopPropagation(); app.closeDialog(top.id, top.kind === 'confirm' ? false : null); }
      if (e.key === 'Tab' && ref.current) {
        const f = [...ref.current.querySelectorAll('button:not([disabled]), input:not([disabled]), select, textarea, [tabindex="0"]')].filter((x) => x.offsetParent);
        if (!f.length) return;
        const i = f.indexOf(document.activeElement);
        if (e.shiftKey && i <= 0) { e.preventDefault(); f[f.length - 1].focus(); }
        else if (!e.shiftKey && i === f.length - 1) { e.preventDefault(); f[0].focus(); }
      }
    };
    window.addEventListener('keydown', key, true);
    return () => { window.removeEventListener('keydown', key, true); prev?.focus?.(); };
  }, [top?.id]);
  if (!top) return null;
  const close = (r) => app.closeDialog(top.id, r);
  const body = top.kind === 'confirm' ? html`<${Confirm} d=${top} close=${close} />`
    : top.kind === 'prompt' ? html`<${Prompt} d=${top} close=${close} />`
    : top.kind === 'conflict' ? html`<${Conflict} d=${top} close=${close} />`
    : top.render(close);
  return html`<div class="scrim" onMouseDown=${(e) => { if (e.target === e.currentTarget) close(top.kind === 'confirm' ? false : null); }}>
    <div class="dlg" ref=${ref} role="dialog" aria-modal="true" style=${{ width: `${top.width || 440}px` }}>${body}</div></div>`;
}

/* ----------------------------------- tasks panel ---------------------------------- */

const KIND_ICON = { copy: 'copy', move: 'cut', delete: 'trash', zip: 'archive', extract: 'extract', duplicates: 'sparkles', upload: 'upload' };

export function TasksPanel() {
  useEmit(app);
  useEffect(() => {
    const t = setInterval(() => {
      // The clean-up page shows its own progress; no need to say it twice.
      const shown = (j) => ['duplicates', 'cleanup'].includes(j.kind) && app.visiblePanes().some((p) => p.view === 'cleanup');
      const long = app.activeJobs.filter((j) => !shown(j)).some((j) => j.local || (Date.now() / 1000 - j.startedAt >= 1));
      if (long && !app.tasksOpen && !app._tasksDismissed) { app.tasksOpen = true; app.emit(); }
      if (!app.activeJobs.length) app._tasksDismissed = false;
    }, 500);
    return () => clearInterval(t);
  }, []);
  if (!app.tasksOpen) return null;
  const jobs = [...app.allJobs].reverse();
  const finished = jobs.some((j) => j.state !== 'running');
  return html`<div class="tasks" role="dialog" aria-label="Background tasks">
    <div class="tasks-head"><b>Tasks</b>
      <div>${finished && html`<button class="link" onClick=${() => app.clearJobs()}>Clear finished</button>`}
      <button class="tb x" aria-label="Close" onClick=${() => { app.tasksOpen = false; app._tasksDismissed = true; app.emit(); }}><${Icon} n="close" size=${14} /></button></div></div>
    <div class="tasks-list">
      ${jobs.length === 0 && html`<p class="tasks-empty">Nothing is running. Copies, moves, deletes and archives show up here.</p>`}
      ${jobs.map((j) => {
        const pct = j.bytesTotal > 0 ? j.bytesDone / j.bytesTotal : j.total > 0 ? j.done / j.total : 0;
        return html`<div key=${j.id} class=${cls('task', j.state)}>
          <${Icon} n=${KIND_ICON[j.kind] || 'clock'} size=${16} />
          <div class="task-main"><div class="task-t" title=${j.title}>${j.title}</div>
            ${j.state === 'running' && html`<div class="bar"><i style=${{ width: `${Math.min(100, Math.round(pct * 100))}%` }} class=${pct === 0 ? 'ind' : ''}></i></div>
              <div class="task-s run"><span class="ell" title=${j.current}>${j.current}</span><span class="n">${j.bytesTotal > 0 ? `${fmtBytes(j.bytesDone)} of ${fmtBytes(j.bytesTotal)}` : j.total ? `${j.done} of ${j.total}` : ''}</span></div>`}
            ${j.state === 'error' && html`<div class="task-s err">${j.error || 'Failed'}</div>`}
            ${j.state === 'done' && html`<div class="task-s">${j.error ? j.error : 'Finished'}</div>`}
            ${j.state === 'cancelled' && html`<div class="task-s">Cancelled</div>`}</div>
          ${j.state === 'running' && !j.local && html`<button class="tb" title="Cancel" aria-label="Cancel" onClick=${() => app.cancelJob(j.id)}><${Icon} n="close" size=${14} /></button>`}
          ${j.state === 'done' && !j.error && html`<${Icon} n="check" size=${15} class="ok" />`}
        </div>`;
      })}
    </div>
  </div>`;
}
