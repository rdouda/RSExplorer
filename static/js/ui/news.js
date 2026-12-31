import { html } from '/vendor/preact.js';
import { app } from '../state/app.js';
import { renderMarkdown } from '../lib/markdown.js';
import { DialogFrame } from './overlays.js';

/** What changed in this version, from its notes on GitHub. */
export function NewsDialog({ close }) {
  const n = app.update?.news;
  return html`<${DialogFrame} title=${`Updated to version ${n?.version || ''}`} icon="sparkles" close=${close}
    foot=${html`<button class="btn primary" autofocus onClick=${() => close(true)}>Done</button>`}>
    ${n?.notes ? html`<div class="md news" dangerouslySetInnerHTML=${{ __html: renderMarkdown(n.notes) }}></div>` : html`<p class="set-p">Small fixes and improvements.</p>`}
  </${DialogFrame}>`;
}
