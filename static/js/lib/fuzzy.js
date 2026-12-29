/** Subsequence fuzzy match with bonuses for word starts and runs. Returns null when it does not match. */
export function fuzzy(query, text) {
  const q = query.toLowerCase(), t = text.toLowerCase();
  if (!q) return { score: 0, idx: [] };
  const idx = [];
  let score = 0, ti = 0, prev = -2;
  for (let qi = 0; qi < q.length; qi++) {
    const c = q[qi];
    let found = -1;
    for (let j = ti; j < t.length; j++) { if (t[j] === c) { found = j; break; } }
    if (found < 0) return null;
    const boundary = found === 0 || /[\s\-_./\\([]/.test(t[found - 1]);
    score += 1 + (found === prev + 1 ? 6 : 0) + (boundary ? 8 : 0) + (found === 0 ? 4 : 0) - Math.min(3, (found - ti) * 0.15);
    idx.push(found); prev = found; ti = found + 1;
  }
  const sub = t.indexOf(q);
  if (sub >= 0) score += 14 + (sub === 0 ? 10 : 0);
  score -= text.length * 0.04;
  return { score, idx };
}

/** Split text into [{t, hit}] runs for rendering with <mark>. */
export function marks(text, idx) {
  if (!idx?.length) return [{ t: text, hit: false }];
  const set = new Set(idx), out = [];
  let cur = '', hit = false;
  for (let i = 0; i < text.length; i++) {
    const h = set.has(i);
    if (h !== hit && cur) { out.push({ t: cur, hit }); cur = ''; }
    hit = h; cur += text[i];
  }
  if (cur) out.push({ t: cur, hit });
  return out;
}
