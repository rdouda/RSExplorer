import { useEffect, useState } from '/vendor/preact.js';

/** Minimal observable. Notifications are coalesced into one microtask. */
export class Emitter {
  constructor() { this._subs = new Set(); this._queued = false; this.rev = 0; }
  subscribe(fn) { this._subs.add(fn); return () => this._subs.delete(fn); }
  emit() {
    this.rev++;
    if (this._queued) return;
    this._queued = true;
    queueMicrotask(() => { this._queued = false; this._subs.forEach((f) => f()); });
  }
}

/** Re-render the calling component whenever any of the emitters change. */
export function useEmit(...emitters) {
  const [, set] = useState(0);
  const seen = emitters.map((e) => e?.rev);
  useEffect(() => {
    // Something may have changed after drawing and before this runs.
    if (emitters.some((e, i) => e && e.rev !== seen[i])) set((n) => n + 1);
    const offs = emitters.filter(Boolean).map((e) => e.subscribe(() => set((n) => n + 1)));
    return () => offs.forEach((o) => o());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, emitters);
}
