import { html } from '/vendor/preact.js';
import { app } from '../state/app.js';
import { useEmit } from '../lib/store.js';
import { cls } from '../lib/util.js';
import { FileView } from './fileview.js';
import { HomeView } from './home.js';
import { SearchView } from './searchview.js';
import { OverviewView } from './overview.js';
import { UsageView } from './usage.js';
import { CleanupView } from './cleanup.js';
import { BinView } from './bin.js';
import { TabDrop, TabStrip } from './tabs.js';
import { AddressBar } from './shell.js';
import { Icon } from '../lib/icons.js';

/** One side of the window. Its tabs share one file view, so switching between them redraws only what
    differs. The other pages keep things of their own and start fresh for each tab. */
export function PaneHost({ pane }) {
  useEmit(pane, app);
  const split = !!app.paneB;
  const active = app.side === pane.side;
  const v = pane.view;
  return html`<section class=${cls('pane', active && 'active', split && 'split')} onMouseDownCapture=${() => app.focusSide(pane.side)} aria-label=${pane.side === 'a' ? 'Left side' : 'Right side'}>
    ${split && html`<div class="pane-tabs"><${TabStrip} side=${pane.side} /></div><div class="pane-head">
      <button class="tb" disabled=${!pane.canBack()} onClick=${() => pane.back()} aria-label="Back"><${Icon} n="back" size=${15} /></button>
      <button class="tb" disabled=${!pane.canUp()} onClick=${() => pane.up()} aria-label="Up"><${Icon} n="up" size=${15} /></button>
      <${AddressBar} pane=${pane} compact />
    </div>`}
    <div class="pane-body">
      ${v === 'home' && html`<${HomeView} pane=${pane} key=${pane.id} />`}
      ${v === 'browse' && html`<${FileView} pane=${pane} />`}
      ${v === 'search' && html`<${SearchView} pane=${pane} key=${pane.id} />`}
      ${v === 'overview' && html`<${OverviewView} pane=${pane} key=${pane.id} />`}
      ${v === 'usage' && html`<${UsageView} pane=${pane} key=${pane.id} />`}
      ${v === 'cleanup' && html`<${CleanupView} pane=${pane} key=${pane.id} />`}
      ${v === 'bin' && html`<${BinView} pane=${pane} key=${pane.id} />`}
      <${TabDrop} side=${pane.side} />
    </div>
  </section>`;
}
