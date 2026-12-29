import { html, useEffect, useRef, useState } from '/vendor/preact.js';
import { app } from '../state/app.js';
import { rawUrl, thumbUrl } from '../lib/api.js';
import { Icon, FileIcon, typeName } from '../lib/icons.js';
import { clamp, cls, fmtDuration, stored } from '../lib/util.js';

/* Where each video was left, so it continues there next time. */
const KEY = 'fx:watched';
const place = (path) => stored.get(KEY, {})[path];
function remember(path, t, dur) {
  const all = stored.get(KEY, {});
  delete all[path];
  if (t > 15 && dur - t > 10 && dur > 60) all[path] = Math.floor(t);
  const keys = Object.keys(all);
  if (keys.length > 200) delete all[keys[0]];
  stored.set(KEY, all);
}

/** Full player for Quick Look. Starts at once: the file streams from disk, nothing is loaded first. */
export function Player({ e, kind, onMeta, onUnplayable }) {
  const v = useRef(null), box = useRef(null), idle = useRef(null), track = useRef(null);
  const [s, set] = useState({ t: 0, d: 0, buf: 0, paused: true, ready: false });
  const [vol, setVol] = useState(stored.get('fx:volume', { v: 0.8, m: false }));
  const [rate, setRate] = useState(1);
  const [loop, setLoop] = useState(false);
  const [fail, setFail] = useState(false);
  const [calm, setCalm] = useState(false);
  const [resumed, setResumed] = useState(0);
  const [hover, setHover] = useState(null);
  const patch = (p) => set((o) => ({ ...o, ...p }));

  useEffect(() => { const el = v.current; if (el) { el.volume = vol.v; el.muted = vol.m; } stored.set('fx:volume', vol); }, [vol]);
  useEffect(() => { if (v.current) v.current.playbackRate = rate; }, [rate]);
  useEffect(() => () => { const el = v.current; if (el?.duration) remember(e.path, el.currentTime, el.duration); clearTimeout(idle.current); }, []);

  const wake = () => { setCalm(false); clearTimeout(idle.current); idle.current = setTimeout(() => setCalm(true), 2200); };
  const toggle = () => { const el = v.current; if (el) (el.paused ? el.play().catch(() => {}) : el.pause()); };
  const seek = (t) => { const el = v.current; if (el?.duration) { el.currentTime = clamp(t, 0, el.duration - 0.05); patch({ t: el.currentTime }); } };
  const full = () => { if (document.fullscreenElement) document.exitFullscreen(); else box.current?.requestFullscreen().catch(() => {}); };

  useEffect(() => {
    const key = (ev) => {
      if (ev.ctrlKey || ev.altKey || ev.metaKey) return;
      const el = v.current; if (!el) return;
      const k = ev.key.toLowerCase();
      const act = {
        ' ': toggle, k: toggle, arrowright: () => seek(el.currentTime + (ev.shiftKey ? 30 : 5)), arrowleft: () => seek(el.currentTime - (ev.shiftKey ? 30 : 5)),
        l: () => seek(el.currentTime + 10), j: () => seek(el.currentTime - 10), m: () => setVol((x) => ({ ...x, m: !x.m })), f: kind === 'video' && full,
        '+': () => setVol((x) => ({ v: clamp(x.v + 0.1, 0, 1), m: false })), '-': () => setVol((x) => ({ ...x, v: clamp(x.v - 0.1, 0, 1) })),
        '.': () => { el.pause(); seek(el.currentTime + 1 / 30); }, ',': () => { el.pause(); seek(el.currentTime - 1 / 30); },
        '>': () => setRate((r) => clamp(r + 0.25, 0.25, 3)), '<': () => setRate((r) => clamp(r - 0.25, 0.25, 3)),
      }[k] || (/^[0-9]$/.test(k) && (() => seek((el.duration * +k) / 10)));
      if (act) { ev.preventDefault(); ev.stopPropagation(); act(); wake(); }
    };
    window.addEventListener('keydown', key, true);
    return () => window.removeEventListener('keydown', key, true);
  }, []);

  const loaded = () => {
    const el = v.current;
    onMeta?.({ duration: el.duration, w: el.videoWidth, h: el.videoHeight });
    // Sound without a picture means the video codec is not supported here.
    if (kind === 'video' && !el.videoWidth) { fell(); return; }
    const at = place(e.path);
    if (at && at < el.duration - 10) { el.currentTime = at; setResumed(at); setTimeout(() => setResumed(0), 5000); }
    patch({ d: el.duration, ready: true });
    el.play().catch(() => {});
    wake();
  };
  const fell = () => { setFail(true); v.current?.pause(); onUnplayable?.(); };

  const at = (ev) => { const r = track.current.getBoundingClientRect(); return clamp((ev.clientX - r.left) / r.width, 0, 1); };
  const scrub = (ev) => {
    ev.preventDefault();
    const was = v.current?.paused; v.current?.pause();
    const mv = (m) => seek(at(m) * s.d);
    const up = () => { window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', up); if (!was) v.current?.play().catch(() => {}); };
    mv(ev); window.addEventListener('pointermove', mv); window.addEventListener('pointerup', up);
  };

  if (fail) {
    return html`<div class="pl-fail">${kind === 'video' && html`<img src=${thumbUrl(e, 640)} alt="" onError=${(x) => x.currentTarget.remove()} />`}
      <h3>This ${typeName(e).toLowerCase()} uses a format that can’t play here</h3>
      <button class="btn primary" onClick=${() => { app.closeQuickLook(); app.ops.open(e, { outside: true }); }}><${Icon} n="external" /> Open in default player</button></div>`;
  }
  const media = { ref: v, src: rawUrl(e.path), preload: 'auto', loop, onLoadedMetadata: loaded, onError: fell, onPlay: () => patch({ paused: false }), onPause: () => patch({ paused: true }),
    onTimeUpdate: () => { const el = v.current; if (!el) return; let b = 0; for (let i = 0; i < el.buffered.length; i++) if (el.buffered.start(i) <= el.currentTime) b = Math.max(b, el.buffered.end(i)); patch({ t: el.currentTime, buf: b }); } };
  const pct = (x) => `${s.d ? (x / s.d) * 100 : 0}%`;
  return html`<div class=${cls('pl', kind, calm && !s.paused && kind === 'video' && 'calm')} ref=${box} onMouseMove=${wake}>
    ${kind === 'video' ? html`<video ...${media} playsinline onClick=${toggle} onDblClick=${full}></video>` : html`<div class="pl-art"><${FileIcon} ext=${e.ext} size=${132} /><audio ...${media}></audio></div>`}
    ${resumed > 0 && html`<button class="pl-chip" onClick=${() => { seek(0); setResumed(0); }}>Continued at ${fmtDuration(resumed)}. Start over</button>`}
    <div class="pl-bar">
      <div class="pl-track" ref=${track} onPointerDown=${scrub} onMouseMove=${(ev) => setHover(at(ev))} onMouseLeave=${() => setHover(null)}>
        <i class="b" style=${{ width: pct(s.buf) }}></i><i class="p" style=${{ width: pct(s.t) }}></i><i class="k" style=${{ left: pct(s.t) }}></i>
        ${hover !== null && s.d > 0 && html`<em style=${{ left: `${hover * 100}%` }}>${fmtDuration(hover * s.d)}</em>`}</div>
      <button onClick=${toggle} title=${s.paused ? 'Play (Space)' : 'Pause (Space)'} aria-label=${s.paused ? 'Play' : 'Pause'}><${Icon} n=${s.paused ? 'play' : 'pause'} size=${18} /></button>
      <span class="pl-time">${fmtDuration(s.t)} / ${fmtDuration(s.d) || '0:00'}</span>
      <span class="grow"></span>
      <button onClick=${() => setVol({ ...vol, m: !vol.m })} title="Mute (M)" aria-label="Mute"><${Icon} n=${vol.m || !vol.v ? 'mute' : 'volume'} size=${17} /></button>
      <input type="range" min="0" max="1" step="0.02" value=${vol.m ? 0 : vol.v} aria-label="Volume" onInput=${(ev) => setVol({ v: +ev.currentTarget.value, m: false })} />
      <button class="txt" onClick=${() => setRate(rate >= 2 ? 0.5 : rate + 0.25)} onContextMenu=${() => setRate(1)} title="Speed (< and >). Right-click for normal">${rate}×</button>
      <button class=${cls(loop && 'on')} onClick=${() => setLoop(!loop)} title="Repeat" aria-label="Repeat" aria-pressed=${loop}><${Icon} n="loop" size=${16} /></button>
      ${kind === 'video' && html`<button onClick=${full} title="Full screen (F)" aria-label="Full screen"><${Icon} n="expand" size=${16} /></button>`}
    </div>
  </div>`;
}
