import { html, useState } from '/vendor/preact.js';
import { groupKinds } from '../lib/icons.js';
import { cls, fmtBytes } from '../lib/util.js';

export const gColor = (g) => `var(--g-${g || 'other'})`;

/** One stacked bar of file kinds, in a fixed order, with `free` left empty at the end. */
export function KindBar({ kinds, extra = [], total, tall }) {
  const parts = [...groupKinds(kinds), ...extra].filter((p) => p.size > 0);
  const all = total || parts.reduce((n, p) => n + p.size, 0) || 1;
  const [tip, setTip] = useState(null);
  return html`<div class=${cls('kbar', tall && 'tall')} onMouseLeave=${() => setTip(null)}>
    ${parts.map((p) => html`<i key=${p.g} style=${{ width: `${(p.size / all) * 100}%`, background: gColor(p.g) }}
      onMouseMove=${(e) => { const r = e.currentTarget.parentElement.getBoundingClientRect(); setTip({ p, x: e.clientX - r.left }); }}></i>`)}
    ${tip && html`<span class="ktip" style=${{ left: `${tip.x}px` }}><b>${tip.p.label}</b>${fmtBytes(tip.p.size)}, ${((tip.p.size / all) * 100).toFixed(1)}%</span>`}</div>`;
}

/** The legend doubles as the table: name, size, share and count for every kind. */
export function KindTable({ kinds, onPick }) {
  const list = groupKinds(kinds).sort((a, b) => b.size - a.size);
  const all = list.reduce((n, p) => n + p.size, 0) || 1;
  return html`<div class="ktable">${list.map((p) => html`<button key=${p.g} disabled=${!onPick || ['packed', 'other'].includes(p.g)} onClick=${() => onPick(p)}>
    <i style=${{ background: gColor(p.g) }}></i><span>${p.label}</span><b>${fmtBytes(p.size)}</b><em>${Math.round((p.size / all) * 100)}%</em><small>${p.count.toLocaleString()} files</small></button>`)}</div>`;
}
