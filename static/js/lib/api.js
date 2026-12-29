import { enc } from './util.js';

export class ApiError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

const HEADERS = { 'X-Requested-With': 'file-explorer' };

export async function api(url, opts = {}) {
  const res = await fetch(url, { ...opts, headers: { ...HEADERS, ...(opts.headers || {}) } });
  let data = null;
  const type = res.headers.get('content-type') || '';
  if (type.includes('json')) { try { data = await res.json(); } catch (_) { /* ignore */ } }
  if (!res.ok) throw new ApiError((data && data.error) || res.statusText || 'Request failed', res.status);
  return data;
}

export function qs(params) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params || {})) {
    if (v === undefined || v === null || v === '' || v === false) continue;
    p.set(k, v === true ? '1' : String(v));
  }
  const s = p.toString();
  return s ? `?${s}` : '';
}

export const get = (url, params, opts) => api(url + qs(params), opts);
export const post = (url, body, opts) => api(url, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}), ...opts,
});
export const put = (url, body) => api(url, {
  method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}),
});

export const rawUrl = (path, download = false) => `/api/file/raw?path=${enc(path)}${download ? '&download=1' : ''}`;
export const thumbUrl = (e, size = 256) => `/api/thumb?path=${enc(e.path)}&size=${size}&v=${e.mtime}-${e.size}`;
export const tmpUrl = (name, asName) => `/api/download?name=${enc(name)}${asName ? `&asName=${enc(asName)}` : ''}`;

/** Upload one file with progress. Resolves with the server response. */
export function uploadFile(file, dir, { conflict = 'keep', onProgress, signal, name } = {}) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', `/api/upload?path=${enc(dir)}&name=${enc(name || file.name)}&conflict=${conflict}`);
    xhr.setRequestHeader('X-Requested-With', 'file-explorer');
    xhr.upload.onprogress = (e) => { if (e.lengthComputable && onProgress) onProgress(e.loaded, e.total); };
    xhr.onload = () => {
      let data = {};
      try { data = JSON.parse(xhr.responseText); } catch (_) { /* ignore */ }
      if (xhr.status >= 200 && xhr.status < 300) resolve(data);
      else reject(new ApiError(data.error || xhr.statusText, xhr.status));
    };
    xhr.onerror = () => reject(new ApiError('Upload failed', 0));
    if (signal) signal.addEventListener('abort', () => { xhr.abort(); reject(new ApiError('Cancelled', 0)); });
    xhr.send(file);
  });
}
