import { html, useEffect, useLayoutEffect, useRef, useState } from '/vendor/preact.js';
import { app } from '../state/app.js';
import { get, post } from '../lib/api.js';
import { native } from '../lib/native.js';
import { useEmit } from '../lib/store.js';
import { highlightLines, languageName, languageOf, MAX_HIGHLIGHT } from '../lib/highlight.js';
import { previewKind, EntryIcon, Icon } from '../lib/icons.js';
import { baseName, cls, collator, parentPath, plural, samePath, stored } from '../lib/util.js';
import { clearPreviews } from './preview.js';
import { DialogFrame, useTabsClose } from './overlays.js';

const MAX = 4 * 1024 * 1024;
export const canEdit = (e) => !!e && !e.isDir && !e.temp && e.size <= MAX && ['text', 'markdown', 'json', 'csv'].includes(previewKind(e));

/** Windows and Unix end lines differently. The text box knows only one way, so it is put back on saving. */
function lineEnds(s) {
  const crlf = (s.match(/\r\n/g) || []).length, all = (s.match(/\r\n|\r|\n/g) || []).length;
  return { eol: all ? (crlf * 2 >= all ? '\r\n' : '\n') : '\r\n', mixed: crlf > 0 && crlf < all || /\r(?!\n)/.test(s) };
}

let turn = 0;
export async function openEditor(e) {
  const old = app.editor, mine = ++turn;
  if (old && samePath(old.e.path, e.path)) return;
  try {
    const d = await get('/api/file/text', { path: e.path, max: MAX });
    if (mine !== turn) return;     // another file was picked meanwhile
    if (!d.editable) return app.toast(d.why, { kind: 'error', action: { label: 'Open in default program', run: () => app.ops.open(e, { outside: true }) } });
    // The old file stays until the new one is here, so the window does not blink.
    if (app.editor && !(await settle(app.editor))) return;
    app.closeQuickLook();
    const text = d.content.replace(/\r\n?/g, '\n');
    app.editor = { e, text, saved: text, lang: languageOf(e.name, e.ext, text), encoding: d.encoding, version: d.version, ...lineEnds(d.content), dirty: false, busy: false };
    app.emit();
  } catch (x) { app.toast(x.message, { kind: 'error' }); }
}

function setDirty(ed, on) {
  if (ed.dirty === on) return;
  ed.dirty = on;
  native('editing', { on });   // the window then neither quits nor updates without asking
  app.emit();
}

async function save(ed, force = false) {
  if (ed.busy) return false;
  ed.busy = true; app.emit();
  const text = ed.text;
  let ok = false;
  try {
    const r = await post('/api/file/save', { path: ed.e.path, content: ed.eol === '\n' ? text : text.replace(/\n/g, ed.eol), encoding: ed.encoding, version: ed.version, force });
    ed.version = r.version; ed.saved = text; ed.mixed = false;
    clearPreviews();
    app.reloadPanes();
    ok = true;
  } catch (x) {
    ed.busy = false;
    if (x.status === 409) {
      const over = await app.confirm({ title: 'Replace the newer version?', message: `“${ed.e.name}” was changed by another program after you opened it. Saving replaces those changes with yours.`, confirm: 'Replace', cancel: 'Keep editing', danger: true });
      return over ? save(ed, true) : false;
    }
    app.toast(x.message, { kind: 'error' });
  }
  ed.busy = false;
  setDirty(ed, ed.text !== ed.saved);
  app.emit();
  return ok;
}

function Unsaved({ name, close }) {
  const first = useRef(null);
  useEffect(() => first.current?.focus(), []);
  return html`<${DialogFrame} title="Save your changes?" icon="alert" close=${close}
    foot=${html`<button class="btn" onClick=${() => close(null)}>Cancel</button><button class="btn" onClick=${() => close('drop')}>Don’t save</button><button ref=${first} class="btn primary" onClick=${() => close('save')}>Save</button>`}>
    <p class="dlg-msg">“${name}” has changes that are not saved yet.</p></${DialogFrame}>`;
}

let asking = null;
/** Asks about changes that are not saved. Resolves with false when the user wants to go on editing. */
function settle(ed) {
  asking ||= (async () => {
    if (!ed.dirty) return true;
    const a = await app.custom((close) => html`<${Unsaved} name=${ed.e.name} close=${close} />`, { width: 440 });
    if (!a || (a === 'save' && (!(await save(ed)) || ed.dirty))) return false;
    setDirty(ed, false);
    return true;
  })().finally(() => { asking = null; });
  return asking;
}

/** Resolves with false when the user wants to go on editing. */
export async function closeEditor() {
  const ed = app.editor;
  if (!ed) return true;
  if (!(await settle(ed))) return false;
  turn++;
  if (app.editor === ed) { app.editor = null; app.emit(); }
  return true;
}

/** Draws the coloured copy under the text box, touching only the lines that changed. */
function paint(layer, lines) {
  const old = layer.lines || [];
  let a = 0, b = 0;
  while (a < old.length && a < lines.length && old[a] === lines[a]) a++;
  while (b < old.length - a && b < lines.length - a && old[old.length - 1 - b] === lines[lines.length - 1 - b]) b++;
  for (let i = old.length - b - a; i > 0; i--) layer.children[a].remove();
  const made = document.createElement('template');
  made.innerHTML = lines.slice(a, lines.length - b).map((l) => `<div>${l || '<br>'}</div>`).join('');
  layer.insertBefore(made.content, layer.children[a] || null);
  layer.lines = lines;
}

/** The folder of the open file: its text files one click away, and the folders around it. */
function Files({ ed }) {
  const home = parentPath(ed.e.path);
  const [dir, setDir] = useState(home);
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [q, setQ] = useState('');
  const list = useRef(null);
  useEffect(() => { setDir(home); }, [home]);
  useEffect(() => {
    let dead = false;
    get('/api/browse', { path: dir }).then((d) => { if (!dead) { setData(d); setError(''); } }).catch((x) => { if (!dead) { setData(null); setError(x.message); } });
    return () => { dead = true; };
  }, [dir, ed.version]);
  useEffect(() => { list.current?.querySelector('.on')?.scrollIntoView({ block: 'nearest' }); }, [data, ed]);
  const go = (path) => { setQ(''); setDir(path); };
  const low = q.trim().toLowerCase();
  const seen = (data?.entries || []).filter((x) => app.settings.showHidden || !x.hidden).sort((a, b) => collator.compare(a.name, b.name));
  const match = (x) => !low || x.name.toLowerCase().includes(low);
  const dirs = seen.filter((x) => x.isDir && match(x)), files = seen.filter((x) => canEdit(x) && match(x));
  const other = seen.filter((x) => !x.isDir && !canEdit(x)).length;
  return html`<nav class="ed-files" aria-label="Files">
    <div class="ed-dir"><button class="tb" title="Up one level" aria-label="Up one level" disabled=${!parentPath(dir)} onClick=${() => go(parentPath(dir))}><${Icon} n="up" size=${14} /></button><b title=${dir} dir="auto">${baseName(dir) || dir}</b></div>
    <input class="fld" value=${q} placeholder="Filter" aria-label="Filter these files" spellcheck="false" onInput=${(x) => setQ(x.currentTarget.value)} onKeyDown=${(x) => { if (x.key === 'Enter' && files[0]) openEditor(files[0]); }} />
    <div class="ed-list" ref=${list}>
      ${error && html`<p class="side-hint">${error}</p>`}
      ${dirs.map((x) => html`<button key=${x.path} class="tn-row" title=${x.path} onClick=${() => go(x.path)}><${EntryIcon} e=${x} size=${16} /><span class="tn-name" dir="auto">${x.name}</span></button>`)}
      ${files.map((x) => { const on = samePath(x.path, ed.e.path); return html`<button key=${x.path} class=${cls('tn-row', on && 'on')} aria-current=${on ? 'true' : undefined} title=${x.path} onClick=${() => openEditor(x)}><${EntryIcon} e=${x} size=${16} /><span class="tn-name" dir="auto">${x.name}${on && ed.dirty ? ' •' : ''}</span></button>`; })}
      ${data && !files.length && html`<p class="side-hint">${low ? 'Nothing matches' : 'No text files in this folder'}</p>`}
      ${data && !low && other > 0 && html`<p class="side-hint">${plural(other, 'other file')} can’t be edited as text</p>`}
    </div></nav>`;
}

export function Editor() {
  useEmit(app);
  const ed = app.editor;
  const box = useRef(null);
  const layer = useRef(null);
  const [wrap, setWrap] = useState(stored.get('fx:wrap', true));
  const [side, setSide] = useState(stored.get('fx:edfiles', true));
  const [pos, setPos] = useState([1, 1]);
  useTabsClose(!!ed, closeEditor);
  const coloured = !!ed?.lang && ed.text.length <= MAX_HIGHLIGHT;
  // The colours move with the text box; a transform, unlike scrolling, is never cut short.
  const follow = () => { const t = box.current, l = layer.current; if (l) l.style.transform = `translate(${-t.scrollLeft}px, ${-t.scrollTop}px)`; };
  const colour = () => { if (layer.current) { paint(layer.current, highlightLines(ed.text, ed.lang)); follow(); } };
  useLayoutEffect(() => { if (!ed) return; const t = box.current; t.value = ed.text; t.focus(); t.setSelectionRange(0, 0); t.scrollTop = 0; t.scrollLeft = 0; setPos([1, 1]); }, [ed]);
  useLayoutEffect(colour, [ed, coloured, wrap]);
  useEffect(() => {
    if (!ed) return;
    const key = (ev) => {
      if (app.dialogs.length) return;
      const k = ev.key.toLowerCase(), ctrl = ev.ctrlKey && !ev.altKey;
      const act = ctrl && k === 's' ? () => save(ed) : k === 'escape' || (ctrl && k === 'w') ? closeEditor : null;
      if (act) { ev.preventDefault(); ev.stopPropagation(); act(); }
      // `insertText` keeps Ctrl+Z working. Shift+Tab still leaves the box.
      else if (k === 'tab' && !ev.shiftKey && !ctrl && ev.target === box.current) { ev.preventDefault(); document.execCommand('insertText', false, '\t'); }
    };
    window.addEventListener('keydown', key, true);
    return () => window.removeEventListener('keydown', key, true);
  }, [ed]);
  if (!ed) return null;
  const where = () => { const t = box.current; if (!t) return; const s = t.value.slice(0, t.selectionStart); const nl = s.lastIndexOf('\n'); setPos([s.split('\n').length, s.length - nl]); };
  const input = (ev) => { ed.text = ev.currentTarget.value; setDirty(ed, ed.text !== ed.saved); where(); if (ed.text.length <= MAX_HIGHLIGHT) colour(); };
  const lines = ed.eol === '\r\n' ? 'Windows line endings' : 'Unix line endings';
  return html`<div class="ql-scrim ed-scrim" onMouseDown=${(ev) => { if (ev.target === ev.currentTarget) closeEditor(); }}><div class="ql ed" role="dialog" aria-label=${`Editing ${ed.e.name}`}>
    <header class="ql-head"><button class=${cls('tb', side && 'on')} aria-pressed=${side} title="Files in this folder" aria-label="Files in this folder" onClick=${() => { stored.set('fx:edfiles', !side); setSide(!side); }}><${Icon} n="sidebar" /></button><${EntryIcon} e=${ed.e} size=${22} />
      <div class="ql-t"><b dir="auto">${ed.e.name}${ed.dirty ? ' •' : ''}</b><span>${parentPath(ed.e.path)}</span></div>
      <button class=${cls('tb', wrap && 'on')} aria-pressed=${wrap} title="Wrap long lines" onClick=${() => { stored.set('fx:wrap', !wrap); setWrap(!wrap); }}>Wrap</button>
      <button class="btn primary" title="Save (Ctrl+S)" disabled=${!ed.dirty || ed.busy} onClick=${() => save(ed)}>${ed.busy ? 'Saving…' : 'Save'}</button>
      <button class="tb" title="Close (Esc)" aria-label="Close" onClick=${closeEditor}><${Icon} n="close" /></button></header>
    <div class="ed-main">${side && html`<${Files} ed=${ed} />`}<div class=${cls('ed-code', coloured && 'coloured', !wrap && 'nowrap')}>
      ${coloured && html`<div class="ed-under" aria-hidden="true"><div class="ed-lines" ref=${layer}></div></div>`}
      <textarea key="text" ref=${box} class="ed-text" aria-label="Text" spellcheck="false" wrap=${wrap ? 'soft' : 'off'} onInput=${input} onKeyUp=${where} onClick=${where} onScroll=${follow}></textarea></div></div>
    <footer class="ql-foot ed-foot"><span role="status">${ed.dirty ? 'Not saved' : 'Saved'}</span><span>Line ${pos[0]}, column ${pos[1]}</span><span>${plural(ed.text.split('\n').length, 'line')}</span><span>${ed.encoding}</span><span>${languageName(ed.lang)}${ed.lang && !coloured ? ', too long to colour' : ''}</span>
      <span>${ed.mixed ? `Mixed line endings, saved as ${lines}` : lines}</span></footer>
  </div></div>`;
}
