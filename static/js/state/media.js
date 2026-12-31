// What is playing. One media element for the whole window, so sound and picture carry on
// while the preview is closed, the folder changes or the window sits in the tray.
import { Emitter } from '../lib/store.js';
import { get, rawUrl, thumbUrl } from '../lib/api.js';
import { previewKind } from '../lib/icons.js';
import { native } from '../lib/native.js';
import { baseName, clamp, isInside, parentPath, samePath, splitExt, stored } from '../lib/util.js';

/* Where each video or long recording was left, so it continues there next time. */
const WATCHED = 'fx:watched';
function remember(e, t, dur) {
  const all = stored.get(WATCHED, {});
  delete all[e.path];
  // Songs start from the top; films, podcasts and audiobooks do not.
  if (t > 15 && dur - t > 10 && dur > (previewKind(e) === 'video' ? 60 : 600)) all[e.path] = Math.floor(t);
  const keys = Object.keys(all);
  if (keys.length > 200) delete all[keys[0]];
  stored.set(WATCHED, all);
}

export const playable = (e) => !!e && !e.isDir && ['video', 'audio'].includes(previewKind(e));

function shuffled(list) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

class Media extends Emitter {
  constructor() {
    super();
    this.app = null;          // set by the app
    this.base = [];           // the queue as it was made
    this.queue = [];          // the queue in the order it plays
    this.current = null;
    this.tags = {};
    this.paused = true; this.t = 0; this.d = 0; this.buf = 0;
    this.failed = false; this.resumed = 0;
    this._auto = false; this._misses = 0; this._saved = 0;
    this._want = false;       // meant to be playing, even if the file stopped coming
    this._retried = false; this._back = 0;
    Object.assign(this, { volume: 0.8, muted: false }, (({ v, m }) => ({ volume: v ?? 0.8, muted: !!m }))(stored.get('fx:volume', {})));
    Object.assign(this, { shuffle: false, repeat: 'off', rate: 1 }, stored.get('fx:play', {}));

    const el = this.el = document.createElement('video');
    el.preload = 'auto';
    el.playsInline = true;
    el.volume = this.volume; el.muted = this.muted;
    // The element stays in the document even when nothing shows it: taking it out would pause it.
    this._park = document.createElement('div');
    this._park.hidden = true;
    this._park.appendChild(el);
    document.body.appendChild(this._park);

    el.addEventListener('loadedmetadata', () => this._loaded());
    el.addEventListener('error', () => { if (this.current && el.getAttribute('src') && !this._reconnect()) this._fell(); });
    el.addEventListener('play', () => { this.paused = false; this._want = true; this._state(); });
    el.addEventListener('pause', () => { this.paused = true; if (!el.error) this._want = false; this._remember(); this._state(); });
    el.addEventListener('ended', () => { if (this.repeat === 'one') { el.currentTime = 0; this.resume(); } else this._advance(1, true); });
    el.addEventListener('timeupdate', () => this._tick());
    window.addEventListener('pagehide', () => this._remember());
    this._keys();
  }

  /* --------------------------------- picture -------------------------------- */

  /** Shows the picture inside `box`. Returns how to give it back. */
  attach(box) {
    box.appendChild(this.el);
    return () => { if (this.el.parentNode === box) this._park.appendChild(this.el); };
  }

  /* ---------------------------------- queue --------------------------------- */

  get index() { return this.current ? this.queue.findIndex((x) => samePath(x.path, this.current.path)) : -1; }
  has(e) { return !!this.current && samePath(this.current.path, e?.path); }

  /** Plays `entry`, with the rest of `list` queued around it. */
  start(list, entry = null) {
    const items = list.filter(playable);
    const first = entry || (this.shuffle ? shuffled(items)[0] : items[0]);
    if (!first) return;
    this.base = items.some((x) => samePath(x.path, first.path)) ? items : [first, ...items];
    this._order(first);
    this._auto = false; this._misses = 0;
    this._load(first);
  }

  /** Jumps to something already queued. */
  jump(entry) { this._auto = false; this._misses = 0; if (this.has(entry)) this.resume(); else this._load(entry); }

  _order(first) {
    this.queue = this.shuffle && first ? [first, ...shuffled(this.base.filter((x) => !samePath(x.path, first.path)))] : [...this.base];
  }

  playNext(entries) { this._enqueue(entries, true); }
  addToQueue(entries) { this._enqueue(entries, false); }
  _enqueue(entries, next) {
    const add = entries.filter((e) => playable(e) && !this.has(e));
    if (!add.length) return;
    if (!this.current) return this.start(add, add[0]);
    const insert = (list) => {
      const rest = list.filter((x) => !add.some((a) => samePath(a.path, x.path)));
      const at = next ? rest.findIndex((x) => samePath(x.path, this.current.path)) + 1 : rest.length;
      rest.splice(at, 0, ...add);
      return rest;
    };
    this.base = insert(this.base);
    this.queue = insert(this.queue);
    this.emit();
  }

  unqueue(entry) {
    if (this.has(entry)) return this.removed([entry.path]);
    const other = (x) => !samePath(x.path, entry.path);
    this.base = this.base.filter(other); this.queue = this.queue.filter(other);
    this.emit();
  }

  /** Forgets everything but what is playing. */
  clearQueue() {
    this.base = this.queue = this.current ? [this.current] : [];
    this.emit();
  }

  /** Files that were deleted, or folders holding them, leave the queue. */
  removed(paths) {
    const gone = (x) => paths.some((p) => isInside(x.path, p));
    const at = this.index;
    const next = this.current && gone(this.current) ? this.queue.slice(at + 1).find((x) => !gone(x)) : null;
    this.base = this.base.filter((x) => !gone(x));
    this.queue = this.queue.filter((x) => !gone(x));
    if (this.current && gone(this.current)) { if (next) this._load(next, !this.paused); else this.stop(); } else this.emit();
  }

  /* -------------------------------- transport ------------------------------- */

  toggle() { if (this.el.paused) this.resume(); else this.el.pause(); }
  resume() { if (this.current && !this.failed) this.el.play().catch(() => {}); }
  pause() { this.el.pause(); }
  seek(t) {
    if (!this.el.duration) return;
    this.el.currentTime = clamp(t, 0, this.el.duration - 0.05);
    this.t = this.el.currentTime;
    this.emit();
  }
  next() { this._auto = false; this._advance(1); }
  /** The first press starts the song again, the second goes back one. */
  prev() { if (this.el.currentTime > 3 || (this.index <= 0 && this.repeat !== 'all')) this.seek(0); else { this._auto = false; this._advance(-1); } }
  get canNext() { return this.index + 1 < this.queue.length || (this.repeat === 'all' && this.queue.length > 1); }

  _advance(step, auto = false) {
    let i = this.index + step;
    if (i < 0 || i >= this.queue.length) {
      if (this.repeat !== 'all' || !this.queue.length) return;
      i = (i + this.queue.length) % this.queue.length;
    }
    if (auto) this._auto = true;
    if (this.has(this.queue[i])) { this.el.currentTime = 0; this.resume(); } else this._load(this.queue[i]);
  }

  stop() {
    this._remember();
    this.current = null; this.base = []; this.queue = []; this.tags = {};
    this.el.pause();
    this.el.removeAttribute('src');
    this.el.load();
    this.paused = true; this.t = this.d = this.buf = 0; this.failed = false;
    this._state();
  }

  /* --------------------------------- options -------------------------------- */

  setVolume(v, muted = false) {
    this.volume = clamp(v, 0, 1); this.muted = muted;
    this.el.volume = this.volume; this.el.muted = muted;
    stored.set('fx:volume', { v: this.volume, m: muted });
    this.emit();
  }
  setRate(r) { this.rate = clamp(r, 0.25, 3); this.el.playbackRate = this.el.defaultPlaybackRate = this.rate; this._keep(); }
  toggleShuffle() { this.shuffle = !this.shuffle; this._order(this.current); this._keep(); }
  cycleRepeat() { this.repeat = { off: 'all', all: 'one', one: 'off' }[this.repeat]; this._keep(); }
  _keep() { stored.set('fx:play', { shuffle: this.shuffle, repeat: this.repeat, rate: this.rate }); this.emit(); }

  /* -------------------------------- loading --------------------------------- */

  get title() { return this.tags.title || (this.current ? splitExt(this.current.name)[0] : ''); }
  get artist() { return this.tags.artist || (this.current ? baseName(parentPath(this.current.path) || '') : ''); }

  _load(entry, play = true) {
    const old = this.current;
    this._remember();
    this.current = entry;
    this.tags = {}; this.t = this.d = this.buf = 0; this.failed = false; this.resumed = 0; this._saved = 0; this._retried = false; this._back = 0;
    this.el.src = rawUrl(entry.path);
    this.el.playbackRate = this.el.defaultPlaybackRate = this.rate;
    if (play) this.resume();
    this._follow(old, entry);
    this._announce();
    this.emit();
    get('/api/media/tags', { path: entry.path }).then((tags) => {
      if (this.current !== entry) return;
      this.tags = tags || {};
      this._announce();
      this.emit();
    }).catch(() => {});
  }

  /** The big preview moves along with the queue when it was showing what just ended. */
  _follow(old, entry) {
    const app = this.app, q = app?.quickLook;
    if (!old || !q || !samePath(q.path, old.path) || samePath(q.path, entry.path)) return;
    app.quickLook = { ...q, path: entry.path, entry };
    if (q.pane.map.has(entry.path)) q.pane.selectOnly([entry.path], true);
    app.emit();
  }

  _loaded() {
    const el = this.el, e = this.current;
    if (!e) return;
    // Sound without a picture means the video codec is not supported here.
    if (previewKind(e) === 'video' && !el.videoWidth) return this._fell();
    this._misses = 0;
    this.d = el.duration;
    if (this._back) { el.currentTime = this._back; this._back = 0; this.emit(); return; }
    const at = stored.get(WATCHED, {})[e.path];
    if (at && at < el.duration - 10) {
      el.currentTime = at;
      this.resumed = at;
      setTimeout(() => { if (this.current === e) { this.resumed = 0; this.emit(); } }, 5000);
    }
    this.emit();
  }

  /** A file that already played is fine: only its stream broke. Opens it again, once, at the same place. */
  _reconnect() {
    const el = this.el;
    if (el.error?.code !== MediaError.MEDIA_ERR_NETWORK || !this.d || this._retried) return false;
    this._retried = true;
    this._back = this.t;
    const play = this._want;
    el.src = rawUrl(this.current.path);
    el.playbackRate = el.defaultPlaybackRate = this.rate;
    if (play) this.resume();
    return true;
  }

  /** It cannot be played. Said in the preview if that is open, otherwise skipped. */
  _fell() {
    this.failed = true;
    this.el.pause();
    const q = this.app?.quickLook;
    if (!this._auto && q && samePath(q.path, this.current.path)) return this.emit();
    this.app?.toast(`“${this.current.name}” can’t be played here`, { kind: 'error' });
    this._misses++;
    if (this.canNext && this._misses < this.queue.length) this._advance(1); else this.stop();
  }

  _tick() {
    const el = this.el;
    let buf = 0;
    for (let i = 0; i < el.buffered.length; i++) if (el.buffered.start(i) <= el.currentTime) buf = Math.max(buf, el.buffered.end(i));
    if (this._back) return;   // reopening: still at the start
    if (!el.paused && el.currentTime > this.t) this._retried = false;
    this.t = el.currentTime; this.buf = buf;
    if (Math.abs(this.t - this._saved) > 10) this._remember();
    this.emit();
  }

  _remember() {
    if (!this.current || !this.el.duration) return;
    this._saved = this.el.currentTime;
    remember(this.current, this.el.currentTime, this.el.duration);
  }

  /* ------------------------------ Windows controls -------------------------- */

  _state() {
    // The window must not be put to sleep while it plays in the tray.
    native('playing', { on: !this.paused && !!this.current, queued: !!this.current });
    if (navigator.mediaSession) navigator.mediaSession.playbackState = !this.current ? 'none' : this.paused ? 'paused' : 'playing';
    if (!this.current && navigator.mediaSession) navigator.mediaSession.metadata = null;
    this.emit();
  }

  /** What the Windows media controls show. */
  _announce() {
    if (!navigator.mediaSession || !this.current) return;
    const art = new URL(thumbUrl(this.current, 512), location.href).href;
    navigator.mediaSession.metadata = new MediaMetadata({ title: this.title, artist: this.artist, album: this.tags.album || '', artwork: [{ src: art, sizes: '512x512' }] });
  }

  /** Media keys on the keyboard and headset buttons. */
  _keys() {
    const session = navigator.mediaSession;
    if (!session) return;
    const on = (name, run) => { try { session.setActionHandler(name, run); } catch (_) { /* not offered here */ } };
    on('play', () => this.resume());
    on('pause', () => this.pause());
    on('stop', () => this.stop());
    on('previoustrack', () => this.prev());
    on('nexttrack', () => this.next());
    on('seekbackward', (d) => this.seek(this.el.currentTime - (d.seekOffset || 10)));
    on('seekforward', (d) => this.seek(this.el.currentTime + (d.seekOffset || 10)));
    on('seekto', (d) => this.seek(d.seekTime));
  }
}

export const media = new Media();
