import { html, useEffect, useRef } from '/vendor/preact.js';
import { app } from '../state/app.js';
import { useEmit } from '../lib/store.js';
import { Icon, EntryIcon, FileIcon, LABELS, labelName, KIND_LABEL } from '../lib/icons.js';
import { baseName, cls, parentPath, plural } from '../lib/util.js';
import { FileView } from './fileview.js';

const KINDS = ['all', 'image', 'video', 'audio', 'pdf', 'doc', 'sheet', 'code', 'text', 'archive'];
const SIZES = [['', 'Any size'], ['tiny', 'Under 1 MB'], ['small', '1 – 10 MB'], ['medium', '10 – 100 MB'], ['large', '100 MB – 1 GB'], ['huge', 'Over 1 GB']];
const DAYS = [['', 'Any time'], ['1', 'Past day'], ['7', 'Past week'], ['30', 'Past month'], ['365', 'Past year']];

function GrepResults({ pane }) {
  const s = pane.search;
  const groups = [];
  for (const m of s.matches) {
    let g = groups[groups.length - 1];
    if (!g || g.path !== m.path) { g = { path: m.path, hits: [] }; groups.push(g); }
    g.hits.push(m);
  }
  const hl = (m) => {
    const t = m.text, a = m.col - 1;
    return html`${t.slice(0, a)}<mark>${t.slice(a, a + m.len)}</mark>${t.slice(a + m.len)}`;
  };
  if (!s.q.trim()) return html`<div class="empty"><${Icon} n="search" size=${34} /><h3>Search inside files</h3><p>Looks through text files in <b>${baseName(s.base || '') || s.base}</b> and everything below it. Skips binaries, files over 5 MB, .git and node_modules.</p></div>`;
  if (!s.loading && !groups.length) return html`<div class="empty"><h3>No matches</h3><p>Nothing in ${plural(s.scanned, 'text file')} contains “${s.q}”.</p></div>`;
  return html`<div class="grep">${groups.map((g) => html`<section key=${g.path}>
    <header onClick=${() => app.go(parentPath(g.path), { select: g.path })} title="Show in folder"><${FileIcon} ext=${g.path.split('.').pop()} size=${16} /><b dir="auto">${baseName(g.path)}</b><span class="mono ell">${parentPath(g.path)}</span><em>${g.hits.length}</em></header>
    ${g.hits.map((m) => html`<div class="gl" onClick=${() => app.go(parentPath(g.path), { select: g.path })} onDblClick=${() => app.ops.open({ path: g.path, isDir: false })}><span class="n">${m.line}</span><code class="mono">${hl(m)}</code></div>`)}</section>`)}
    ${s.truncated && html`<p class="pv-note">Showing the first ${s.matches.length} matches. Narrow the search to see more.</p>`}</div>`;
}

export function SearchView({ pane }) {
  useEmit(pane, app);
  const s = pane.search;
  const input = useRef(null);
  useEffect(() => { input.current?.focus(); input.current?.select(); }, [pane.search?.mode]);
  if (!s) return null;
  const content = s.mode === 'content';
  const base = s.base;
  const indexed = base ? app.isIndexed(base) : app.roots.length > 0;
  const noIndex = !content && (s.scope === 'here' ? !indexed : app.roots.length === 0);
  const set = (p, run = true) => pane.patchSearch(p, { run });
  const chip = (k) => html`<button key=${k} class=${cls('chipb', s.kind === k && 'on')} onClick=${() => set({ kind: k, ext: [] })}>${k === 'all' ? 'Everything' : KIND_LABEL[k]}</button>`;

  return html`<div class="sv">
    <div class="sv-head">
      <div class="sv-q"><${Icon} n="search" size=${18} />
        <input ref=${input} value=${s.q} placeholder=${content ? 'Text to find inside files' : 'Search file and folder names'} spellcheck="false"
          onInput=${(e) => set({ q: e.currentTarget.value })}
          onKeyDown=${(e) => { e.stopPropagation(); if (e.key === 'Enter') pane.runSearch(); if (e.key === 'Escape') { if (s.q) set({ q: '' }); else pane.back(); } }} />
        ${s.loading && html`<span class="spin"></span>`}
        ${s.q && html`<button class="tb x" aria-label="Clear" onClick=${() => { set({ q: '' }); input.current?.focus(); }}><${Icon} n="close" size=${14} /></button>`}
        <div class="seg-ctl"><button class=${cls(!content && 'on')} onClick=${() => set({ mode: 'names' })}>Names</button><button class=${cls(content && 'on')} onClick=${() => set({ mode: 'content', base: s.base || pane.cwd || app.home })}>Contents</button></div>
      </div>
      <div class="sv-opts">
        ${!content && html`<div class="seg-ctl"><button class=${cls(s.scope === 'here' && 'on')} disabled=${!base} onClick=${() => set({ scope: 'here' })} title=${base || ''}>${base ? `In ${baseName(base) || base}` : 'This folder'}</button>
          <button class=${cls(s.scope === 'all' && 'on')} onClick=${() => set({ scope: 'all' })}>Everywhere indexed</button></div>`}
        ${content && html`<span class="sv-base">in <b class="mono">${s.base}</b></span>
          <label class="chk"><input type="checkbox" checked=${s.regex} onChange=${(e) => set({ regex: e.currentTarget.checked })} /> Regex</label>
          <label class="chk"><input type="checkbox" checked=${s.caseSensitive} onChange=${(e) => set({ caseSensitive: e.currentTarget.checked })} /> Match case</label>`}
        <div class="chips">${KINDS.map(chip)}</div>
        ${!content && html`<select class="fld pick" value=${s.size} onChange=${(e) => set({ size: e.currentTarget.value })} aria-label="Size">${SIZES.map(([v, l]) => html`<option value=${v}>${l}</option>`)}</select>
          <select class="fld pick" value=${s.days} onChange=${(e) => set({ days: e.currentTarget.value })} aria-label="Modified">${DAYS.map(([v, l]) => html`<option value=${v}>${l}</option>`)}</select>
          <select class="fld pick" value=${s.kindOnly || ''} onChange=${(e) => set({ kindOnly: e.currentTarget.value })} aria-label="Items"><option value="">Files and folders</option><option value="file">Files only</option><option value="dir">Folders only</option></select>
          <select class="fld pick" value=${s.label} onChange=${(e) => set({ label: e.currentTarget.value })} aria-label="Label"><option value="">Any label</option><option value="any">Any colour</option>${LABELS.map((c) => html`<option value=${c}>${labelName(c)}</option>`)}</select>
          <button class=${cls('chipb', s.star && 'on')} onClick=${() => set({ star: !s.star })}><${Icon} n="star" size=${12} fill=${s.star} /> Starred</button>`}
      </div>
      ${s.error && html`<p class="fld-err">${s.error}</p>`}
    </div>
    <div class="sv-body">
      ${noIndex && html`<div class="empty"><${Icon} n="database" size=${36} /><h3>${s.scope === 'here' ? 'This folder isn’t indexed yet' : 'Nothing is indexed yet'}</h3>
        <p>Indexing reads file names once so searches finish in milliseconds. It never changes your files.</p>
        <div class="empty-actions"><button class="btn primary" onClick=${() => app.startIndex([s.scope === 'here' && base ? base : app.home])}><${Icon} n="database" /> Index ${s.scope === 'here' && base ? baseName(base) || base : 'your home folder'}</button>
          <button class="btn" onClick=${() => set({ mode: 'content' })}>Search inside files instead</button></div></div>`}
      ${!noIndex && content && html`<${GrepResults} pane=${pane} />`}
      ${!noIndex && !content && html`${pane.items.length === 0 && !s.loading && (s.q || s.label || s.star || s.kind !== 'all') ? html`<div class="empty"><h3>No results</h3><p>Nothing matches. Try fewer words — use <code>-word</code> to exclude, or quotes for phrases.</p></div>` : null}
        ${pane.items.length === 0 && !s.q && !s.label && !s.star && s.kind === 'all' && !s.loading ? html`<div class="empty"><${Icon} n="search" size=${34} /><h3>Search by name</h3><p>Type to search. Words are combined with AND. Use <code>-draft</code> to exclude, or <code>"exact phrase"</code>.</p></div>` : null}
        <${FileView} pane=${pane} />`}
    </div>
  </div>`;
}
