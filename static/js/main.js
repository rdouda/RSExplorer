import { html, render, useEffect } from '/vendor/preact.js';
import { app } from './state/app.js';
import { handleKey } from './state/commands.js';
import { inApp } from './lib/native.js';
import { useEmit } from './lib/store.js';
import { Icon, FolderIcon } from './lib/icons.js';
import { TabBar, Toolbar, CommandBar, StatusBar, Splitter } from './ui/shell.js';
import { Sidebar } from './ui/sidebar.js';
import { PaneHost } from './ui/panehost.js';
import { Details } from './ui/details.js';
import { ContextMenu, Toasts, DialogHost, TasksPanel } from './ui/overlays.js';
import { Palette } from './ui/palette.js';
import { QuickLook } from './ui/quicklook.js';
import { Editor } from './ui/editor.js';
import { Quick } from './ui/quick.js';
import { PlayerBar } from './ui/player.js';

function Root() {
  useEmit(app, app.ready ? app.pane : null);
  useEffect(() => {
    window.addEventListener('keydown', handleKey);
    const stop = (e) => { if (e.dataTransfer && (e.dataTransfer.types.includes('Files') || e.dataTransfer.types.includes('application/x-tab') || app.drag)) e.preventDefault(); };
    window.addEventListener('dragover', stop);
    window.addEventListener('drop', stop);
    // Mouse back/forward buttons navigate history.
    const mouse = (e) => { if (e.button === 3) { e.preventDefault(); app.pane.back(); } else if (e.button === 4) { e.preventDefault(); app.pane.forward(); } };
    window.addEventListener('mouseup', mouse);
    // Look for text selections, not the browser's own menu.
    window.addEventListener('contextmenu', (e) => { if (!/^(INPUT|TEXTAREA)$/.test(e.target.tagName)) e.preventDefault(); });
    return () => { window.removeEventListener('keydown', handleKey); window.removeEventListener('dragover', stop); window.removeEventListener('drop', stop); window.removeEventListener('mouseup', mouse); };
  }, []);
  useEffect(() => { if (app.ready) document.title = `${app.pane.title} - RSExplorer`; });
  if (!app.ready) return html`<div class="boot"><${FolderIcon} size=${44} /></div>`;
  const s = app.settings;
  const showDet = s.detailsOpen && ['browse', 'search'].includes(app.pane.view);
  return html`<div class=${'app' + (inApp ? ' native' : '')} style=${{ '--side-w': `${s.sidebarW}px`, '--det-w': `${s.detailsW}px` }}>
    <${TabBar} /><${Toolbar} /><${CommandBar} />
    <div class=${'body' + (s.sidebarOpen ? '' : ' no-side') + (showDet ? '' : ' no-det')}>
      ${s.sidebarOpen && html`<${Sidebar} /><${Splitter} kind="sidebar" />`}
      <main class=${'panes' + (app.paneB ? ' two' : '')} style=${{ '--at': s.splitAt }}>
        <${PaneHost} pane=${app.tabOf('a').pane} key="a" />
        ${app.paneB && html`<${Splitter} kind="panes" key="s" /><${PaneHost} pane=${app.paneB} key="b" />`}
      </main>
      ${showDet && html`<${Splitter} kind="details" /><${Details} />`}
    </div>
    <${PlayerBar} />
    <${StatusBar} />
    <${ContextMenu} /><${Toasts} /><${DialogHost} /><${TasksPanel} /><${Palette} /><${QuickLook} /><${Editor} />
  </div>`;
}

// The Win+E window loads the same page and shows only the launcher.
if (window.__init?.quick) render(html`<${Quick} />`, document.getElementById('root'));
else {
  render(html`<${Root} />`, document.getElementById('root'));
  app.init().catch((e) => { console.error(e); document.getElementById('root').textContent = `Failed to start: ${e.message}`; });
}
