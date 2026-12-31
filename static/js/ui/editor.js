import { html, useEffect, useRef, useState } from '/vendor/preact.js';
import { app } from '../state/app.js';
import { get, post } from '../lib/api.js';
import { native } from '../lib/native.js';
import { useEmit } from '../lib/store.js';
import { previewKind, EntryIcon, Icon } from '../lib/icons.js';
import { cls, parentPath, plural, stored } from '../lib/util.js';
import { clearPreviews } from './preview.js';
import { DialogFrame } from './overlays.js';

const MAX = 4 * 1024 * 1024;
export const canEdit = (e) => !!e && !e.isDir && !e.temp && e.size <= MAX && ['text', 'markdown', 'json', 'csv'].includes(previewKind(e));

/** Windows and Unix end lines differently. The text box knows only one way, so it is put back on saving. */
function lineEnds(s) {
  const crlf = (s.match(/\r\n/g) || []).length, all = (s.match(/\r\n|\r|\n/g) || []).length;
  return { eol: all ? (crlf * 2 >= all ? '\r\n' : '\n') : '\r\n', mixed: crlf > 0 && crlf < all || /\r(?!\n)/.test(s) };
}

export async function openEditor(e) {
  if (app.editor && !(await closeEditor())) return;
  try {
    const d = await get('/api/file/text', { path: e.path, max: MAX });
    if (!d.editable) return app.toast(d.why, { kind: 'error', action: { label: 'Open in default program', run: () => app.ops.open(e, { outside: true }) } });
    app.closeQuickLook();
    const text = d.content.replace(/\r\n?/g, '\n');
    app.editor = { e, text, saved: text, encoding: d.encoding, version: d.version, ...lineEnds(d.content), dirty: false, busy: false };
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
/** Resolves with false when the user wants to go on editing. */
export function closeEditor() {
  const ed = app.editor;
  if (!ed) return Promise.resolve(true);
  asking ||= (async () => {
    if (ed.dirty) {
      const a = await app.custom((close) => html`<${Unsaved} name=${ed.e.name} close=${close} />`, { width: 440 });
      if (!a || (a === 'save' && !(await save(ed)))) return false;
    }
    setDirty(ed, false);
    app.editor = null;
    app.emit();
    return true;
  })().finally(() => { asking = null; });
  return asking;
}

export function Editor() {
  useEmit(app);
  const ed = app.editor;
  const box = useRef(null);
  const [wrap, setWrap] = useState(stored.get('fx:wrap', true));
  const [pos, setPos] = useState([1, 1]);
  useEffect(() => { if (!ed) return; const t = box.current; t.value = ed.text; t.focus(); t.setSelectionRange(0, 0); t.scrollTop = 0; setPos([1, 1]); }, [ed]);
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
  const input = (ev) => { ed.text = ev.currentTarget.value; setDirty(ed, ed.text !== ed.saved); where(); };
  const lines = ed.eol === '\r\n' ? 'Windows line endings' : 'Unix line endings';
  return html`<div class="ql-scrim ed-scrim"><div class="ql ed" role="dialog" aria-label=${`Editing ${ed.e.name}`}>
    <header class="ql-head"><${EntryIcon} e=${ed.e} size=${22} />
      <div class="ql-t"><b dir="auto">${ed.e.name}${ed.dirty ? ' •' : ''}</b><span>${parentPath(ed.e.path)}</span></div>
      <button class=${cls('tb', wrap && 'on')} aria-pressed=${wrap} title="Wrap long lines" onClick=${() => { stored.set('fx:wrap', !wrap); setWrap(!wrap); }}>Wrap</button>
      <button class="btn primary" title="Save (Ctrl+S)" disabled=${!ed.dirty || ed.busy} onClick=${() => save(ed)}>${ed.busy ? 'Saving…' : 'Save'}</button>
      <button class="tb" title="Close (Esc)" aria-label="Close" onClick=${closeEditor}><${Icon} n="close" /></button></header>
    <textarea ref=${box} class=${cls('ed-text', !wrap && 'nowrap')} aria-label="Text" spellcheck="false" wrap=${wrap ? 'soft' : 'off'} onInput=${input} onKeyUp=${where} onClick=${where}></textarea>
    <footer class="ql-foot ed-foot"><span role="status">${ed.dirty ? 'Not saved' : 'Saved'}</span><span>Line ${pos[0]}, column ${pos[1]}</span><span>${plural(ed.text.split('\n').length, 'line')}</span><span>${ed.encoding}</span>
      <span>${ed.mixed ? `Mixed line endings, saved as ${lines}` : lines}</span></footer>
  </div></div>`;
}
