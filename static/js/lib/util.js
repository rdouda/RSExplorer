// Small, dependency-free helpers shared across the UI.

export const cls = (...a) => a.filter(Boolean).join(' ');
export const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
export const enc = encodeURIComponent;
export const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
let _uid = 0;
export const uid = (p = 'id') => `${p}${++_uid}${Math.random().toString(36).slice(2, 6)}`;

export function debounce(fn, ms) {
  let t;
  const d = (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
  d.cancel = () => clearTimeout(t);
  d.flush = (...a) => { clearTimeout(t); fn(...a); };
  return d;
}

/* ------------------------------ formatting ------------------------------ */

export function fmtBytes(n, digits) {
  n = Number(n) || 0;
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB', 'PB'];
  let i = -1;
  do { n /= 1024; i++; } while (n >= 1024 && i < units.length - 1);
  const d = digits ?? (n >= 100 ? 0 : n >= 10 ? 1 : 2);
  return `${n.toFixed(d)} ${units[i]}`;
}

export function plural(n, one, many = `${one}s`) {
  return `${Number(n).toLocaleString()} ${Number(n) === 1 ? one : many}`;
}

const dFull = new Intl.DateTimeFormat(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const dSame = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const dLong = new Intl.DateTimeFormat(undefined, { dateStyle: 'full', timeStyle: 'medium' });

export function fmtDate(ts) {
  if (!ts) return '—';
  const d = new Date(ts * 1000);
  return (d.getFullYear() === new Date().getFullYear() ? dSame : dFull).format(d);
}
export const fmtDateLong = (ts) => (ts ? dLong.format(new Date(ts * 1000)) : '—');

export function relTime(ts) {
  if (!ts) return '';
  const diff = Date.now() / 1000 - ts;
  if (diff < 45) return 'just now';
  if (diff < 3600) return `${Math.round(diff / 60)} min ago`;
  if (diff < 86400) return `${Math.round(diff / 3600)} h ago`;
  if (diff < 86400 * 30) return `${Math.round(diff / 86400)} d ago`;
  if (diff < 86400 * 365) return `${Math.round(diff / (86400 * 30))} mo ago`;
  return `${Math.round(diff / (86400 * 365))} y ago`;
}

export function fmtDuration(s) {
  if (!isFinite(s)) return '';
  s = Math.round(s);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return (h ? `${h}:${String(m).padStart(2, '0')}` : `${m}`) + `:${String(r).padStart(2, '0')}`;
}

/* ---------------------------------- paths -------------------------------- */

export const sepOf = (p) => (String(p).includes('\\') && !String(p).startsWith('/') ? '\\' : '/');
export const isWinPath = (p) => /^[a-zA-Z]:|^\\\\/.test(String(p));
const trimEnd = (p) => (p.length > 3 ? p.replace(/[\\/]+$/, '') : p);

export function baseName(p) {
  const t = String(p).replace(/[\\/]+$/, '');
  const i = Math.max(t.lastIndexOf('\\'), t.lastIndexOf('/'));
  return i < 0 ? t : t.slice(i + 1) || t;
}

export function parentPath(p) {
  const t = String(p).replace(/[\\/]+$/, '');
  const i = Math.max(t.lastIndexOf('\\'), t.lastIndexOf('/'));
  if (i < 0) return null;
  if (i === 0) return t.length > 1 ? '/' : null;
  const par = t.slice(0, i);
  if (/^[a-zA-Z]:$/.test(par)) return par + '\\';
  if (/^\\\\[^\\]+$/.test(par)) return null;
  return par;
}

export function joinPath(dir, name) {
  const s = sepOf(dir);
  return dir.endsWith('\\') || dir.endsWith('/') ? dir + name : dir + s + name;
}

/** Breadcrumb segments: [{label, path}] from the root down to `path`. */
export function pathSegments(path) {
  const out = [];
  if (!path) return out;
  if (/^[a-zA-Z]:/.test(path)) {
    const parts = path.split(/[\\/]+/).filter(Boolean);
    let acc = '';
    parts.forEach((p, i) => {
      acc = i === 0 ? `${p}\\` : `${acc.replace(/\\$/, '')}\\${p}`;
      out.push({ label: i === 0 ? p : p, path: acc });
    });
  } else if (path.startsWith('\\\\')) {
    const parts = path.split('\\').filter(Boolean);
    let acc = `\\\\${parts[0] || ''}`;
    out.push({ label: acc, path: acc + (parts[1] ? '' : '') });
    parts.slice(1).forEach((p) => { acc += `\\${p}`; out.push({ label: p, path: acc }); });
  } else {
    out.push({ label: '/', path: '/' });
    let acc = '';
    path.split('/').filter(Boolean).forEach((p) => { acc += `/${p}`; out.push({ label: p, path: acc }); });
  }
  return out;
}

export const samePath = (a, b) => !!a && !!b && trimEnd(a).toLowerCase() === trimEnd(b).toLowerCase();
export const isInside = (child, parent) => {
  const c = trimEnd(child).toLowerCase(), p = trimEnd(parent).toLowerCase();
  return c === p || c.startsWith(p.endsWith('\\') || p.endsWith('/') ? p : p + sepOf(parent)) ;
};

export function splitExt(name) {
  const i = name.lastIndexOf('.');
  return i > 0 ? [name.slice(0, i), name.slice(i)] : [name, ''];
}

export const driveLetter = (d) => d.mount.replace(/[\\/]+$/, '') || d.mount;
export const driveName = (d) => `${d.name && d.name !== d.mount ? d.name : d.removable ? 'USB drive' : 'Local disk'} (${driveLetter(d)})`;

/** Which drive/root does a path live on? Used to pick move vs. copy for drag and drop. */
export function volumeOf(p) {
  const m = /^[a-zA-Z]:/.exec(p);
  if (m) return m[0].toLowerCase();
  if (p.startsWith('\\\\')) return p.split('\\').slice(0, 4).join('\\').toLowerCase();
  return '/';
}

/* ------------------------------- text/misc ------------------------------- */

export function copyText(text) {
  if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(text);
  const ta = document.createElement('textarea');
  ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
  document.body.appendChild(ta); ta.select();
  try { document.execCommand('copy'); } finally { ta.remove(); }
  return Promise.resolve();
}

/** One value of localStorage as JSON, never throwing. */
export const stored = {
  get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch (_) { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (_) { /* full or blocked */ } },
};

export function downloadUrl(url, name) {
  const a = document.createElement('a');
  a.href = url; if (name) a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
}

export function hueFor(text) {
  let h = 0;
  for (const ch of String(text)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h % 360;
}
