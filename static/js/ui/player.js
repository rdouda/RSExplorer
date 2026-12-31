import { html, useEffect, useLayoutEffect, useRef, useState } from '/vendor/preact.js';
import { app } from '../state/app.js';
import { media, playable } from '../state/media.js';
import { useEmit } from '../lib/store.js';
import { thumbUrl } from '../lib/api.js';
import { Icon, FileIcon, previewKind, typeName } from '../lib/icons.js';
import { clamp, cls, fmtDuration, samePath } from '../lib/util.js';

/** Where the picture of the video that is playing appears. */
function Screen({ class: kind, onClick, onDblClick, title }) {
  const box = useRef(null);
  useLayoutEffect(() => media.attach(box.current), []);
  return html`<div class=${kind} ref=${box} onClick=${onClick} onDblClick=${onDblClick} title=${title}></div>`;
}

/** The album art or video frame Windows has for a file. */
export function Cover({ e, size }) {
  const [bad, setBad] = useState(false);
  useEffect(() => setBad(false), [e.path]);
  if (bad) return html`<span class="cover none" style=${{ width: `${size}px`, height: `${size}px` }}><${FileIcon} ext=${e.ext} size=${Math.round(size * 0.82)} /></span>`;
  return html`<img class="cover" style=${{ width: `${size}px`, height: `${size}px` }} src=${thumbUrl(e, size > 100 ? 640 : 128)} alt="" draggable=${false} onError=${() => setBad(true)} />`;
}

function Seek({ t, d, buf }) {
  const track = useRef(null);
  const [hover, setHover] = useState(null);
  const at = (ev) => { const r = track.current.getBoundingClientRect(); return clamp((ev.clientX - r.left) / r.width, 0, 1); };
  const scrub = (ev) => {
    ev.preventDefault();
    const was = media.paused; media.pause();
    const mv = (m) => media.seek(at(m) * media.d);
    const up = () => { window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', up); if (!was) media.resume(); };
    mv(ev); window.addEventListener('pointermove', mv); window.addEventListener('pointerup', up);
  };
  const pct = (x) => `${d ? (x / d) * 100 : 0}%`;
  return html`<div class="pl-track" ref=${track} onPointerDown=${scrub} onMouseMove=${(ev) => setHover(at(ev))} onMouseLeave=${() => setHover(null)}>
    <i class="b" style=${{ width: pct(buf) }}></i><i class="p" style=${{ width: pct(t) }}></i><i class="k" style=${{ left: pct(t) }}></i>
    ${hover !== null && d > 0 && html`<em style=${{ left: `${hover * 100}%` }}>${fmtDuration(hover * d)}</em>`}</div>`;
}

const Btn = ({ icon, label, onClick, on, disabled, size = 17, extra }) => html`<button class=${cls(on && 'on', extra)} title=${label} aria-label=${label} disabled=${disabled} onClick=${onClick}><${Icon} n=${icon} size=${size} /></button>`;

const Volume = () => html`<${Btn} icon=${media.muted || !media.volume ? 'mute' : 'volume'} label="Mute" onClick=${() => media.setVolume(media.volume, !media.muted)} />
  <input type="range" min="0" max="1" step="0.02" value=${media.muted ? 0 : media.volume} aria-label="Volume" onInput=${(ev) => media.setVolume(+ev.currentTarget.value)} />`;

const Shuffle = () => html`<${Btn} icon="shuffle" label=${media.shuffle ? 'Shuffle is on' : 'Shuffle'} on=${media.shuffle} onClick=${() => media.toggleShuffle()} />`;

const Repeat = () => html`<button class=${cls('rep', media.repeat !== 'off' && 'on')} title=${{ off: 'Repeat', all: 'Repeating the queue', one: 'Repeating this one' }[media.repeat]} aria-label="Repeat" aria-pressed=${media.repeat !== 'off'} onClick=${() => media.cycleRepeat()}>
  <${Icon} n="loop" size=${16} />${media.repeat === 'one' && html`<b>1</b>`}</button>`;

/** Full player for Quick Look. Starts at once: the file streams from disk, nothing is loaded first. */
export function Player({ e, kind, onMeta }) {
  useEmit(media);
  const box = useRef(null), idle = useRef(null);
  const [calm, setCalm] = useState(false);
  const mine = media.has(e);

  useEffect(() => {
    const q = app.quickLook;
    if (media.has(e)) { if (q?.play) media.resume(); return; }
    // Opened from the queue itself: keep its order.
    if (q?.queued && media.queue.some((x) => samePath(x.path, e.path))) { media.jump(e); return; }
    const all = q?.list || (q?.pane.map.has(q.path) ? q.pane.order.map((p) => q.pane.map.get(p)) : [e]);
    media.start(all.filter((x) => playable(x) && previewKind(x) === kind), e);
  }, [e.path]);
  useEffect(() => { if (mine && media.d) onMeta?.({ duration: media.d, w: media.el.videoWidth, h: media.el.videoHeight }); }, [mine, media.d]);
  useEffect(() => () => clearTimeout(idle.current), []);

  const wake = () => { setCalm(false); clearTimeout(idle.current); idle.current = setTimeout(() => setCalm(true), 2200); };
  const full = () => { if (document.fullscreenElement) document.exitFullscreen(); else box.current?.requestFullscreen().catch(() => {}); };

  useEffect(() => {
    const key = (ev) => {
      if (ev.ctrlKey || ev.altKey || ev.metaKey) return;
      const el = media.el, k = ev.key.toLowerCase();
      const act = {
        ' ': () => media.toggle(), k: () => media.toggle(), arrowright: () => media.seek(el.currentTime + (ev.shiftKey ? 30 : 5)), arrowleft: () => media.seek(el.currentTime - (ev.shiftKey ? 30 : 5)),
        l: () => media.seek(el.currentTime + 10), j: () => media.seek(el.currentTime - 10), m: () => media.setVolume(media.volume, !media.muted), f: kind === 'video' && full,
        n: () => media.next(), p: () => media.prev(),
        '+': () => media.setVolume(media.volume + 0.1), '-': () => media.setVolume(media.volume - 0.1, media.muted),
        '.': () => { media.pause(); media.seek(el.currentTime + 1 / 30); }, ',': () => { media.pause(); media.seek(el.currentTime - 1 / 30); },
        '>': () => media.setRate(media.rate + 0.25), '<': () => media.setRate(media.rate - 0.25),
      }[k] || (/^[0-9]$/.test(k) && (() => media.seek((el.duration * +k) / 10)));
      if (act) { ev.preventDefault(); ev.stopPropagation(); act(); wake(); }
    };
    window.addEventListener('keydown', key, true);
    return () => window.removeEventListener('keydown', key, true);
  }, []);

  if (mine && media.failed) {
    return html`<div class="pl-fail">${kind === 'video' && html`<img src=${thumbUrl(e, 640)} alt="" onError=${(x) => x.currentTarget.remove()} />`}
      <h3>This ${typeName(e).toLowerCase()} uses a format that can’t play here</h3>
      <button class="btn primary" onClick=${() => { media.stop(); app.closeQuickLook(); app.ops.open(e, { outside: true }); }}><${Icon} n="external" /> Open in default player</button></div>`;
  }
  const t = mine ? media.t : 0, d = mine ? media.d : 0, paused = !mine || media.paused;
  const many = media.queue.length > 1;
  return html`<div class=${cls('pl', kind, calm && !paused && kind === 'video' && 'calm')} ref=${box} onMouseMove=${wake}>
    ${kind === 'video' ? html`<${Screen} class="pl-screen" onClick=${() => media.toggle()} onDblClick=${full} />`
      : html`<div class="pl-art"><${Cover} e=${e} size=${232} />${mine && html`<div class="pl-title"><b dir="auto">${media.title}</b><span dir="auto">${media.artist}</span></div>`}</div>`}
    ${mine && media.resumed > 0 && html`<button class="pl-chip" onClick=${() => { media.seek(0); media.resumed = 0; media.emit(); }}>Continued at ${fmtDuration(media.resumed)}. Start over</button>`}
    <div class="pl-bar">
      <${Seek} t=${t} d=${d} buf=${mine ? media.buf : 0} />
      ${many && html`<${Btn} icon="prev" label="Previous (P)" onClick=${() => media.prev()} />`}
      <${Btn} icon=${paused ? 'play' : 'pause'} size=${18} label=${paused ? 'Play (Space)' : 'Pause (Space)'} onClick=${() => media.toggle()} />
      ${many && html`<${Btn} icon="next" label="Next (N)" disabled=${!media.canNext} onClick=${() => media.next()} />`}
      <span class="pl-time">${fmtDuration(t)} / ${fmtDuration(d) || '0:00'}</span>
      <span class="grow"></span>
      <${Volume} />
      <button class="txt" onClick=${() => media.setRate(media.rate >= 2 ? 0.5 : media.rate + 0.25)} onContextMenu=${() => media.setRate(1)} title="Speed (< and >). Right-click for normal">${media.rate}×</button>
      ${many && html`<${Shuffle} />`}
      <${Repeat} />
      ${kind === 'video' && html`<${Btn} icon="expand" size=${16} label="Full screen (F)" onClick=${full} />`}
    </div>
  </div>`;
}

function Queue({ onClose }) {
  const list = useRef(null);
  const box = useRef(null);
  useEffect(() => { list.current?.querySelector('.on')?.scrollIntoView({ block: 'center' }); }, []);
  // A press anywhere else closes it. The buttons of the player stay usable next to it.
  useEffect(() => {
    const down = (ev) => { if (!box.current?.contains(ev.target) && !ev.target.closest?.('.player button:not(.player-title, .player-art), .player input, .player .pl-track')) onClose(); };
    const esc = (ev) => { if (ev.key === 'Escape' && !app.dialogs.length && !app.quickLook && !app.editor) { ev.stopPropagation(); onClose(); } };
    window.addEventListener('mousedown', down, true);
    window.addEventListener('keydown', esc, true);
    return () => { window.removeEventListener('mousedown', down, true); window.removeEventListener('keydown', esc, true); };
  }, []);
  // A very long queue is shown around the current item.
  const from = Math.max(0, media.index - 50), shown = media.queue.slice(from, from + 250);
  return html`<div class="queue" role="dialog" aria-label="Queue" ref=${box}>
    <header><b>Queue</b><span>${media.index + 1} of ${media.queue.length}</span><button class="queue-clear" title="Remove everything except what is playing" disabled=${media.queue.length < 2} onClick=${() => media.clearQueue()}>Clear queue</button><${Btn} icon="close" size=${14} label="Close the queue" onClick=${onClose} /></header>
    <div class="queue-list" ref=${list}>${shown.map((e) => html`<div key=${e.path} class=${cls('queue-row', media.has(e) && 'on')}>
      <button class="queue-go" title=${e.path} onClick=${() => media.jump(e)}><${Cover} e=${e} size=${32} /><span dir="auto">${e.name}</span></button>
      <${Btn} icon="close" size=${12} extra="queue-x" label="Remove from the queue" onClick=${() => media.unqueue(e)} /></div>`)}</div>
  </div>`;
}

/** Always at the bottom while something is queued, whatever is on screen above it. */
export function PlayerBar() {
  useEmit(media, app);
  const [queue, setQueue] = useState(false);
  const e = media.current;
  useEffect(() => { if (!e) setQueue(false); }, [!e]);
  if (!e) return null;
  const video = previewKind(e) === 'video';
  // While the big preview shows it, the picture belongs there.
  const big = !!app.quickLook && samePath(app.quickLook.path, e.path);
  const expand = () => app.openQuickLook(app.pane, e, { list: media.queue, queued: true });
  return html`<footer class="player" aria-label="Player">
    <div class="player-now">
      ${video && !big ? html`<${Screen} class="player-video" onClick=${expand} title="Show large" />`
        : html`<button class="player-art" title="Show large" aria-label="Show large" onClick=${expand}><${Cover} e=${e} size=${52} /></button>`}
      <button class="player-title" title=${e.path} onClick=${expand}><b dir="auto">${media.title}</b><span dir="auto">${media.artist}</span></button>
    </div>
    <div class="player-mid">
      <div class="player-btns">
        <${Shuffle} />
        <${Btn} icon="prev" label="Previous" onClick=${() => media.prev()} />
        <${Btn} icon=${media.paused ? 'play' : 'pause'} extra="player-play" label=${media.paused ? 'Play' : 'Pause'} onClick=${() => media.toggle()} />
        <${Btn} icon="next" label="Next" disabled=${!media.canNext} onClick=${() => media.next()} />
        <${Repeat} />
      </div>
      <div class="player-seek"><span>${fmtDuration(media.t) || '0:00'}</span><${Seek} t=${media.t} d=${media.d} buf=${media.buf} /><span>${fmtDuration(media.d) || '0:00'}</span></div>
    </div>
    <div class="player-side">
      <${Volume} />
      <${Btn} icon="list" label="Queue" on=${queue} onClick=${() => setQueue(!queue)} />
      <${Btn} icon="close" label="Stop and close the player" onClick=${() => media.stop()} />
    </div>
    ${queue && html`<${Queue} onClose=${() => setQueue(false)} />`}
  </footer>`;
}
