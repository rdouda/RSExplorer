import { baseName, parentPath, samePath } from './util.js';

/** How many recent folders the sidebar shows, and how many more it unfolds. */
export const RECENT_TOP = 5, RECENT_MORE = 10;

/** The list after opening `path`. A folder among the ones on screen stays where it is, so nothing
    moves under the pointer; any other goes to the top. `listed` tells which ones the sidebar shows. */
export function visit(recents, path, listed = () => true, now = Date.now()) {
  const list = [...(recents || [])];
  const i = list.findIndex((r) => samePath(r.p, path));
  const entry = { p: path, c: 1, t: now };
  if (i >= 0) {
    Object.assign(entry, { ...list[i], c: list[i].c + 1, t: now });
    if (list.filter(listed).slice(0, RECENT_TOP).includes(list[i])) { list[i] = entry; return list; }
    list.splice(i, 1);
  }
  list.unshift(entry);
  // Full: forget the one visited longest ago, wherever it sits.
  while (list.length > 100) list.splice(list.reduce((old, r, k) => (r.t < list[old].t ? k : old), 0), 1);
  return list;
}

/** For folders of the same name in different places: the nearest folder above `path` that tells it
    from the others in `paths`. Empty when the name alone will do. */
export function whichOne(path, paths) {
  const low = (p) => (baseName(p) || p).toLowerCase();
  let twins = paths.filter((p) => !samePath(p, path) && low(p) === low(path));
  let at = path;
  while (twins.length) {
    at = parentPath(at);
    if (!at) return parentPath(path) || '';
    twins = twins.map((p) => p && parentPath(p)).filter((p) => p && low(p) === low(at));
    if (!twins.length) return baseName(at) || at;
  }
  return '';
}
