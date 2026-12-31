import { html, useEffect, useMemo, useState } from '/vendor/preact.js';
import { app } from '../state/app.js';
import { useEmit } from '../lib/store.js';
import { get, post } from '../lib/api.js';
import { Icon, EntryIcon, FolderIcon, FileIcon, typeName, LABELS } from '../lib/icons.js';
import { baseName, cls, copyText, fmtBytes, fmtDateLong, parentPath, plural, splitExt, relTime } from '../lib/util.js';
import { COMMANDS, prettyKey } from '../state/commands.js';
import { STYLES } from '../lib/themes.js';
import { DialogFrame } from './overlays.js';

/* ----------------------------------- zip name ----------------------------------- */

function ZipName({ entries, close }) {
  const def = entries.length === 1 ? splitExt(entries[0].name)[0] : baseName(parentPath(entries[0].path) || '') || 'Archive';
  const [v, setV] = useState(def);
  const go = () => v.trim() && close(v.trim().replace(/\.zip$/i, ''));
  return html`<${DialogFrame} title="Compress to ZIP" icon="archive" close=${close}
    sub=${entries.length === 1 ? entries[0].name : plural(entries.length, 'item')}
    foot=${html`<button class="btn" onClick=${() => close(null)}>Cancel</button><button class="btn primary" onClick=${go}>Compress</button>`}>
    <label class="fld-l">Archive name</label>
    <div class="fld-suffix"><input class="fld" autofocus value=${v} spellcheck="false" onInput=${(e) => setV(e.currentTarget.value)} onKeyDown=${(e) => e.key === 'Enter' && go()} /><span>.zip</span></div>
  </${DialogFrame}>`;
}
export const ZipNameDialog = (p) => html`<${ZipName} ...${p} />`;

/* ---------------------------------- properties ---------------------------------- */

function Row({ k, children, mono }) { return html`<div class="pr-row"><dt>${k}</dt><dd class=${mono ? 'mono' : ''}>${children}</dd></div>`; }

function Properties({ entries, folder, close }) {
  const single = entries && entries.length === 1 ? entries[0] : null;
  const path = single ? single.path : folder;
  const [meta, setMeta] = useState(null);
  const [size, setSize] = useState(null);
  const [hash, setHash] = useState(null);
  const [busy, setBusy] = useState(false);
  const multi = entries && entries.length > 1;

  useEffect(() => {
    let dead = false;
    if (path) get('/api/file/meta', { path }).then((m) => !dead && setMeta(m)).catch(() => {});
    const dirs = multi ? entries.filter((e) => e.isDir) : (single?.isDir || !entries ? [{ path }] : []);
    if (dirs.length) {
      Promise.all(dirs.map((d) => get('/api/analyze/size', { path: d.path }))).then((rs) => {
        if (dead) return;
        setSize({ size: rs.reduce((n, r) => n + r.size, 0), files: rs.reduce((n, r) => n + r.files, 0), folders: rs.reduce((n, r) => n + r.folders, 0), partial: rs.some((r) => r.partial), source: rs[0].source });
      }).catch(() => {});
    }
    return () => { dead = true; };
  }, [path]);

  const runHash = async () => { setBusy(true); try { setHash(await get('/api/file/hash', { path })); } catch (e) { app.toast(e.message, { kind: 'error' }); } setBusy(false); };
  const title = multi ? `${entries.length} items` : (meta?.name || single?.name || baseName(path) || path);
  const total = multi ? entries.filter((e) => !e.isDir).reduce((n, e) => n + e.size, 0) + (size?.size || 0) : null;

  return html`<${DialogFrame} title="Properties" icon="info" close=${close}
    foot=${html`<button class="btn primary" onClick=${() => close(null)}>Done</button>`}>
    <div class="pr-head">
      ${single ? html`<${EntryIcon} e=${single} size=${44} />` : multi ? html`<${Icon} n="layers" size=${34} />` : html`<${FolderIcon} size=${44} />`}
      <div><b dir="auto">${title}</b><span>${multi ? 'Multiple selection' : single ? typeName(single) : 'Folder'}</span></div>
    </div>
    <dl class="pr">
      ${!multi && html`<${Row} k="Location" mono><span class="ell" title=${path}>${parentPath(path) || path}</span>
        <button class="link" onClick=${() => { copyText(path); app.toast('Path copied'); }}>Copy path</button><//>`}
      ${multi
        ? html`<${Row} k="Contents">${plural(entries.filter((e) => !e.isDir).length, 'file')}, ${plural(entries.filter((e) => e.isDir).length, 'folder')}<//>
               <${Row} k="Total size">${fmtBytes(total)}${size?.partial ? ' (so far)' : ''}<//>`
        : html`<${Row} k="Size">${!single || single.isDir ? (size ? `${fmtBytes(size.size)}${size.partial ? '+' : ''}` : 'Calculating…') : `${fmtBytes(meta?.size ?? single?.size ?? 0)}  (${(meta?.size ?? single?.size ?? 0).toLocaleString()} bytes)`}<//>
               ${size && html`<${Row} k="Contains">${plural(size.files, 'file')}, ${plural(size.folders, 'folder')} ${html`<small class="muted">(${size.source === 'index' ? 'from the index' : 'scanned now'})</small>`}<//>`}`}
      ${meta && !multi && html`
        <${Row} k="Modified">${fmtDateLong(meta.mtime)} <small class="muted">${relTime(meta.mtime)}</small><//>
        ${meta.ctime ? html`<${Row} k="Created">${fmtDateLong(meta.ctime)}<//>` : null}
        ${meta.atime ? html`<${Row} k="Accessed">${fmtDateLong(meta.atime)}<//>` : null}
        ${meta.mime && html`<${Row} k="MIME type" mono>${meta.mime}<//>`}
        <${Row} k="Attributes">${[meta.readonly && 'Read-only', meta.hidden && 'Hidden', meta.link && `Link → ${meta.target || ''}`].filter(Boolean).join(', ') || 'Normal'}<//>`}
    </dl>
    ${single && !single.isDir && html`<div class="pr-hash">
      <div class="pr-hash-h"><b>Checksums</b>${!hash && html`<button class="btn sm" disabled=${busy} onClick=${runHash}>${busy ? 'Calculating…' : 'Calculate'}</button>`}</div>
      ${hash && ['md5', 'sha1', 'sha256'].map((a) => html`<div class="hash-row"><span>${a.toUpperCase()}</span><code class="mono">${hash[a]}</code>
        <button class="tb" title="Copy" aria-label=${`Copy ${a}`} onClick=${() => { copyText(hash[a]); app.toast(`${a.toUpperCase()} copied`); }}><${Icon} n="copy" size=${14} /></button></div>`)}
    </div>`}
  </${DialogFrame}>`;
}
export const PropertiesDialog = (p) => html`<${Properties} ...${p} />`;

/* -------------------------------- bulk rename ---------------------------------- */

const titleCase = (s) => s.toLowerCase().replace(/(^|[\s_\-.])(\p{L})/gu, (m, a, b) => a + b.toUpperCase());

function BulkRename({ entries, close }) {
  const [mode, setMode] = useState('replace');
  const [o, setO] = useState({ find: '', repl: '', regex: false, cs: false, prefix: '', suffix: '', pattern: '{name}_{n}', start: 1, pad: 2, kase: 'lower', withExt: false });
  const set = (p) => setO({ ...o, ...p });
  const [busy, setBusy] = useState(false);

  const rows = useMemo(() => {
    const out = entries.map((e, i) => {
      const [stem, ext] = e.isDir ? [e.name, ''] : splitExt(e.name);
      let name = stem, ex = ext;
      try {
        if (mode === 'replace' && o.find) {
          const re = new RegExp(o.regex ? o.find : o.find.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), o.cs ? 'g' : 'gi');
          name = stem.replace(re, o.repl);
        } else if (mode === 'affix') { name = o.prefix + stem + o.suffix; }
        else if (mode === 'number') {
          const n = String(+o.start + i).padStart(+o.pad, '0');
          name = o.pattern.replaceAll('{name}', stem).replaceAll('{n}', n);
        } else if (mode === 'case') {
          const f = { lower: (s) => s.toLowerCase(), upper: (s) => s.toUpperCase(), title: titleCase, sentence: (s) => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase() }[o.kase];
          name = f(stem); if (o.withExt) ex = f(ext);
        }
      } catch (_) { return { e, next: e.name, bad: 'Invalid pattern' }; }
      const next = name + ex;
      return { e, next, bad: next !== e.name && /[\\/:*?"<>|]/.test(next) ? 'Illegal character' : !next.trim() ? 'Empty name' : null };
    });
    const count = new Map();
    out.forEach((r) => count.set(r.next.toLowerCase(), (count.get(r.next.toLowerCase()) || 0) + 1));
    const existing = new Set([...(app.pane.map?.keys() || [])].map((p) => baseName(p).toLowerCase()));
    const mine = new Set(entries.map((e) => e.name.toLowerCase()));
    out.forEach((r) => {
      if (r.bad || r.next === r.e.name) return;
      if (count.get(r.next.toLowerCase()) > 1) r.bad = 'Duplicate name';
      else if (existing.has(r.next.toLowerCase()) && !mine.has(r.next.toLowerCase())) r.bad = 'Already exists';
    });
    return out;
  }, [entries, mode, o]);

  const changes = rows.filter((r) => r.next !== r.e.name);
  const problems = changes.filter((r) => r.bad).length;

  const apply = async () => {
    setBusy(true);
    const done = [];
    try {
      const olds = new Set(changes.map((r) => r.e.name.toLowerCase()));
      const cyc = changes.filter((r) => olds.has(r.next.toLowerCase()));
      const temps = new Map();
      for (const r of cyc) {                      // park colliding names first
        const t = `.fx-tmp-${Math.random().toString(36).slice(2, 8)}-${r.e.name}`;
        const res = await post('/api/fs/rename', { path: r.e.path, newName: t });
        temps.set(r, res.path);
      }
      for (const r of changes) {
        const from = temps.get(r) || r.e.path;
        const res = await post('/api/fs/rename', { path: from, newName: r.next });
        done.push({ from: r.e.path, to: res.path, old: r.e.name, next: r.next });
      }
      app.toast(`Renamed ${plural(done.length, 'item')}`, { kind: 'ok', action: { label: 'Undo', run: () => app.ops.undo() } });
      app.ops.pushUndo({
        label: `rename ${plural(done.length, 'item')}`,
        undo: async () => { for (const d of done) await post('/api/fs/rename', { path: d.to, newName: d.old }); },
        redo: async () => { for (const d of done) await post('/api/fs/rename', { path: d.from, newName: d.next }); },
      });
      await app.ops.afterChange([parentPath(entries[0].path)]);
      app.pane.selectOnly(done.map((d) => d.to));
      close(true);
    } catch (e) { app.toast(`${e.message}${done.length ? ` (${done.length} already renamed)` : ''}`, { kind: 'error' }); await app.ops.afterChange(); }
    setBusy(false);
  };

  const modes = [['replace', 'Find and replace'], ['affix', 'Add text'], ['number', 'Number'], ['case', 'Change case']];
  return html`<${DialogFrame} title=${`Rename ${plural(entries.length, 'item')}`} icon="wand" close=${close}
    foot=${html`<span class="foot-note">${changes.length ? `${plural(changes.length, 'change')}${problems ? `, ${plural(problems, 'problem')}` : ''}` : 'No changes yet'}</span>
      <button class="btn" onClick=${() => close(null)}>Cancel</button><button class="btn primary" disabled=${!changes.length || problems > 0 || busy} onClick=${apply}>${busy ? 'Renaming…' : 'Rename'}</button>`}>
    <div class="seg-ctl wide">${modes.map(([k, l]) => html`<button class=${cls(mode === k && 'on')} onClick=${() => setMode(k)}>${l}</button>`)}</div>
    <div class="br-opts">
      ${mode === 'replace' && html`<input class="fld" placeholder="Find" value=${o.find} onInput=${(e) => set({ find: e.currentTarget.value })} />
        <input class="fld" placeholder="Replace with" value=${o.repl} onInput=${(e) => set({ repl: e.currentTarget.value })} />
        <label class="chk"><input type="checkbox" checked=${o.regex} onChange=${(e) => set({ regex: e.currentTarget.checked })} /> Regular expression</label>
        <label class="chk"><input type="checkbox" checked=${o.cs} onChange=${(e) => set({ cs: e.currentTarget.checked })} /> Match case</label>`}
      ${mode === 'affix' && html`<input class="fld" placeholder="Text before the name" value=${o.prefix} onInput=${(e) => set({ prefix: e.currentTarget.value })} />
        <input class="fld" placeholder="Text after the name" value=${o.suffix} onInput=${(e) => set({ suffix: e.currentTarget.value })} />`}
      ${mode === 'number' && html`<input class="fld wide2" title="Use {name} and {n}" value=${o.pattern} onInput=${(e) => set({ pattern: e.currentTarget.value })} />
        <label class="chk">Start <input class="fld sm" type="number" value=${o.start} onInput=${(e) => set({ start: +e.currentTarget.value })} /></label>
        <label class="chk">Digits <input class="fld sm" type="number" min="1" max="8" value=${o.pad} onInput=${(e) => set({ pad: +e.currentTarget.value })} /></label>`}
      ${mode === 'case' && html`<select class="fld" value=${o.kase} onChange=${(e) => set({ kase: e.currentTarget.value })}>
          <option value="lower">lowercase</option><option value="upper">UPPERCASE</option><option value="title">Title Case</option><option value="sentence">Sentence case</option></select>
        <label class="chk"><input type="checkbox" checked=${o.withExt} onChange=${(e) => set({ withExt: e.currentTarget.checked })} /> Include extension</label>`}
    </div>
    <div class="br-list">${rows.slice(0, 200).map((r) => html`<div class=${cls('br-row', r.next !== r.e.name && 'chg', r.bad && 'bad')}>
      <span class="from" dir="auto">${r.e.name}</span><${Icon} n="forward" size=${12} /><span class="to" dir="auto">${r.next}</span>${r.bad && html`<em>${r.bad}</em>`}</div>`)}
      ${rows.length > 200 && html`<div class="br-row more">and ${rows.length - 200} more…</div>`}</div>
  </${DialogFrame}>`;
}
export const BulkRenameDialog = (p) => html`<${BulkRename} ...${p} />`;

/* ----------------------------------- settings ----------------------------------- */

function Switch({ on, onChange, label, desc }) {
  return html`<label class="sw-row"><span><b>${label}</b>${desc && html`<small>${desc}</small>`}</span>
    <input type="checkbox" role="switch" class="sw" checked=${on} onChange=${(e) => onChange(e.currentTarget.checked)} /></label>`;
}

const ACCENTS = [['cobalt', 'Cobalt'], ['indigo', 'Indigo'], ['violet', 'Violet'], ['pink', 'Pink'], ['rose', 'Rose'], ['red', 'Red'], ['orange', 'Orange'], ['amber', 'Amber'], ['lime', 'Lime'], ['green', 'Green'], ['teal', 'Teal'], ['sky', 'Sky'], ['graphite', 'Graphite']];

/** The looks of one mode, each drawn in its own colours. Picking one also switches to its mode. */
function Styles({ mode, title }) {
  const s = app.settings, key = `${mode}Style`;
  return html`<h3>${title}</h3><div class="looks">${STYLES[mode].map(([id, name]) => html`<button key=${id} class=${cls('look', s[key] === id && 'on')} aria-pressed=${s[key] === id}
    onClick=${() => app.setSettings({ [key]: id, ...(s.theme !== 'system' && s.theme !== mode ? { theme: mode } : {}) })}>
    <span class="look-pic" data-theme=${mode} data-style=${id}><i></i><b><u></u><u></u><u></u></b></span>${name}</button>`)}</div>`;
}

function Updates() {
  const u = app.update;
  if (!u?.supported) return null;
  const busy = u.phase === 'checking' || u.phase === 'downloading';
  const text = { idle: 'Not checked yet', checking: 'Checking…', downloading: `Downloading ${u.version}…`, current: `Up to date, checked ${relTime(u.checkedAt)}`,
    ready: u.failedBefore ? `Version ${u.version} did not install last time` : app.settings.autoUpdate ? `Version ${u.version} goes in when you close the window` : `Version ${u.version} is ready`, failed: u.error }[u.phase];
  return html`<div class="upd-row"><span role="status">${text}</span>${u.phase === 'ready'
    ? html`<button class="btn primary" disabled=${app.updating} onClick=${() => app.installUpdate()}>${app.updating ? 'Updating…' : 'Update now'}</button>`
    : html`<button class="btn" disabled=${busy} onClick=${() => app.checkUpdate()}>Check for updates</button>`}</div>
    ${u.news && html`<p class="set-p"><button class="link" onClick=${() => app.showNews()}>What changed in this version</button></p>`}
    <${Switch} label="Update automatically" desc="Downloads new versions from GitHub and installs them while the window is closed and the player is empty. You see what changed next time." on=${app.settings.autoUpdate} onChange=${(v) => app.setSettings({ autoUpdate: v })} />`;
}

function Settings({ close }) {
  useEmit(app);
  const [tab, setTab] = useState('look');
  const s = app.settings;
  const info = app.appInfo, win = info?.integration || {}, ix = app.index;
  const tabs = [['look', 'Appearance', 'sun'], ['files', 'Files', 'folder'], ...(info?.window ? [['win', 'Windows', 'windows']] : []), ['index', 'Search', 'database'], ['about', 'About', 'info']];
  const plug = async (key, on) => { try { const r = await post('/api/app/integration', { key, on }); app.appInfo = { ...info, integration: r.integration }; app.emit(); } catch (e) { app.toast(e.message, { kind: 'error' }); } };
  return html`<${DialogFrame} title="Settings" icon="sliders" close=${close} foot=${html`<button class="btn primary" onClick=${() => close(null)}>Done</button>`}>
    <div class="set">
      <nav class="set-nav">${tabs.map(([k, l, ic]) => html`<button class=${cls(tab === k && 'on')} onClick=${() => setTab(k)}><${Icon} n=${ic} size=${15} />${l}</button>`)}</nav>
      <div class="set-body">
        ${tab === 'look' && html`
          <h3>Theme</h3>
          <div class="seg-ctl wide">${[['system', 'System'], ['light', 'Light'], ['dark', 'Dark']].map(([k, l]) => html`<button class=${cls(s.theme === k && 'on')} onClick=${() => app.setSettings({ theme: k })}>${l}</button>`)}</div>
          <${Styles} mode="light" title="Light look" />
          <${Styles} mode="dark" title="Dark look" />
          <h3>Accent colour</h3>
          <div class="accents">${ACCENTS.map(([k, l]) => html`<button class=${cls('acc', s.accent === k && 'on')} title=${l} aria-label=${l} aria-pressed=${s.accent === k} data-accent=${k} onClick=${() => app.setSettings({ accent: k })}></button>`)}</div>
          <h3>Density</h3>
          <div class="seg-ctl wide">${[['comfortable', 'Comfortable'], ['compact', 'Compact']].map(([k, l]) => html`<button class=${cls(s.density === k && 'on')} onClick=${() => app.setSettings({ density: k })}>${l}</button>`)}</div>`}
        ${tab === 'files' && html`
          <${Switch} label="Show hidden files" desc="Dotfiles, and items marked hidden or system on Windows." on=${s.showHidden} onChange=${(v) => app.setSettings({ showHidden: v })} />
          <${Switch} label="Open pictures, videos, music and PDFs here" desc="Double-click plays or shows them at once. Ctrl+Shift+Enter always uses the default program." on=${s.openInside} onChange=${(v) => app.setSettings({ openInside: v })} />
          <${Switch} label="Play videos silently when selected" desc="In the details pane on the right." on=${s.autoplay} onChange=${(v) => app.setSettings({ autoplay: v })} />
          <${Switch} label="Folders first" desc="Keep folders above files when sorting." on=${s.foldersFirst} onChange=${(v) => app.setSettings({ foldersFirst: v })} />
          <${Switch} label=${`Ask before moving to the ${app.ops.trashName}`} desc="You can always undo with Ctrl+Z. Permanent deletes always ask." on=${s.confirmDelete} onChange=${(v) => app.setSettings({ confirmDelete: v })} />
          <h3>Default view</h3>
          <div class="seg-ctl wide">${[['details', 'Details'], ['compact', 'Compact'], ['grid', 'Icons']].map(([k, l]) => html`<button class=${cls(s.viewMode === k && 'on')} onClick=${() => { app.setSettings({ viewMode: k }); app.pane.setView(k); }}>${l}</button>`)}</div>`}
        ${tab === 'win' && html`
          <${Switch} label="Use for folders and Win+E" desc="Folders, “Show in folder”, and This PC open here instead of Windows Explorer, and Win+E opens quick search. Control Panel and the Recycle Bin still open in Windows." on=${!!win.default} onChange=${(v) => plug('default', v)} />
          <${Switch} label="“Open in RSExplorer” in the right-click menu" desc="On folders and drives in Windows Explorer and on the desktop." on=${!!win.menu} onChange=${(v) => plug('menu', v)} />
          <${Switch} label="Start with Windows" desc="Waits quietly in the tray, so the first window opens instantly." on=${!!win.startup} onChange=${(v) => plug('startup', v)} />
          <${Switch} label="Keep running when closed" desc="Closing the window leaves RSExplorer in the tray. Turn off to quit instead." on=${s.closeToTray} onChange=${(v) => app.setSettings({ closeToTray: v, trayHint: true })} />
          <${Switch} label="Search from anywhere with Ctrl+Alt+Space" desc="Works in every program while RSExplorer is running." on=${s.hotkey} onChange=${(v) => app.setSettings({ hotkey: v })} />`}
        ${tab === 'index' && ix && html`
          <p class="set-p">RSExplorer learns all fixed drives by itself and follows every change, so there is nothing to set up. Windows system files are left out. Contents of package and cache folders are measured but not searched.</p>
          <dl class="pr">
            <div class="pr-row"><dt>Status</dt><dd>${{ first: `Learning this PC, ${Math.round(ix.progress * 100)}%`, catchup: 'Checking for changes made while closed', idle: 'Up to date', waiting: 'Starting' }[ix.phase]}</dd></div>
            <div class="pr-row"><dt>Searchable</dt><dd>${plural(ix.items, 'file or folder', 'files and folders')}</dd></div>
            <div class="pr-row"><dt>Drives</dt><dd>${ix.roots.map((r) => `${r.path} ${fmtBytes(r.size)}`).join(', ')}</dd></div>
            <div class="pr-row"><dt>Memory</dt><dd>${fmtBytes(ix.memory)}</dd></div>
          </dl>
          <p class="set-p">It uses a small part of one processor core, more when you are away, and stops for full-screen games and battery saver.</p>
          <${Switch} label="Pause background updates" desc="Search keeps working with what is already known. Turns itself off when you restart." on=${ix.paused} onChange=${(v) => app.pauseIndex(v)} />`}
        ${tab === 'about' && html`
          <div class="about"><img src="/icon.png" width="56" height="56" alt="" /><div><b>RSExplorer</b><span>Version ${info?.version || ''}</span></div></div>
          <${Updates} />
          <p class="set-p">Your files, searches and settings stay on this PC.</p>
          <button class="btn" onClick=${() => { close(null); setTimeout(() => app.custom((c) => ShortcutsDialog({ close: c }), { width: 640 }), 0); }}><${Icon} n="keyboard" /> Keyboard shortcuts</button>`}
      </div>
    </div>
  </${DialogFrame}>`;
}
export const SettingsDialog = (p) => html`<${Settings} ...${p} />`;

/* ---------------------------------- shortcuts ----------------------------------- */

const GROUPS = [
  ['Navigate', ['back', 'forward', 'up', 'refresh', 'address', 'filter', 'palette', 'search']],
  ['Select and open', ['selectAll', 'open', 'openOutside', 'edit', 'openTab', 'quickLook', 'winMenu', 'properties']],
  ['Edit', ['cut', 'copy', 'paste', 'copyPath', 'rename', 'delete', 'deletePerm', 'undo', 'redo', 'newFolder', 'newFile', 'pin']],
  ['Tabs and panes', ['newTab', 'closeTab', 'reopenTab', 'nextTab', 'split', 'moveTab', 'switchPane', 'copyOther', 'moveOther']],
  ['View', ['toggleHidden', 'toggleSidebar', 'toggleDetails', 'viewDetails', 'viewCompact', 'viewGrid', 'settings']],
];
function Shortcuts({ close }) {
  const by = Object.fromEntries(COMMANDS.map((c) => [c.id, c]));
  return html`<${DialogFrame} title="Keyboard shortcuts" icon="keyboard" close=${close} foot=${html`<button class="btn primary" onClick=${() => close(null)}>Close</button>`}>
    <div class="keys">${GROUPS.map(([g, ids]) => html`<section><h3>${g}</h3>${ids.filter((id) => by[id]).map((id) => html`<div class="key-row"><span>${by[id].title}</span><span class="kk">${(by[id].keys || []).slice(0, 2).map((k) => html`<kbd>${prettyKey(k)}</kbd>`)}</span></div>`)}</section>`)}
      <section><h3>Also</h3>
        <div class="key-row"><span>Jump to an item by typing its name</span><span class="kk"><kbd>a–z</kbd></span></div>
        <div class="key-row"><span>Extend selection</span><span class="kk"><kbd>Shift</kbd> + <kbd>↑</kbd><kbd>↓</kbd></span></div>
        <div class="key-row"><span>Copy instead of move when dragging</span><span class="kk"><kbd>Ctrl</kbd></span></div>
        <div class="key-row"><span>Open folder in a new tab</span><span class="kk"><kbd>Middle click</kbd></span></div>
        <div class="key-row"><span>Search from any program</span><span class="kk"><kbd>Ctrl</kbd> + <kbd>Alt</kbd> + <kbd>Space</kbd></span></div>
        <div class="key-row"><span>Zoom icons</span><span class="kk"><kbd>Ctrl</kbd> + <kbd>scroll</kbd></span></div>
      </section></div>
  </${DialogFrame}>`;
}
export const ShortcutsDialog = (p) => html`<${Shortcuts} ...${p} />`;
