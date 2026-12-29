import { highlight } from './highlight.js';
import { rawUrl } from './api.js';

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const safeUrl = (u) => (/^(https?:|mailto:|#|\/|\.{0,2}\/|[\w.-]+(\/|$))/i.test(u.trim()) && !/^\s*javascript:/i.test(u) ? u.trim() : '#');

function inline(src, opts) {
  const codes = [];
  let s = esc(src).replace(/`([^`]+)`/g, (_, c) => { codes.push(c); return `\u0000${codes.length - 1}\u0000`; });
  s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+&quot;[^&]*&quot;)?\)/g, (_, alt, url) => {
    if (/^https?:/i.test(url)) return `<a class="md-img-off" href="${safeUrl(url)}" target="_blank" rel="noopener noreferrer">[image: ${alt || url}]</a>`;
    if (/^data:image\//i.test(url)) return `<img src="${url}" alt="${alt}">`;
    const sep = opts.baseDir.includes('\\') ? '\\' : '/';
    const path = /^([a-zA-Z]:|\/)/.test(url) ? url : `${opts.baseDir}${sep}${decodeURI(url).replace(/^\.\//, '').replace(/\//g, sep)}`;
    return `<img src="${rawUrl(path)}" alt="${alt}" loading="lazy">`;
  });
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+&quot;[^&]*&quot;)?\)/g, (_, t, url) => `<a href="${safeUrl(url)}" target="_blank" rel="noopener noreferrer">${t}</a>`);
  s = s.replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, '$1<a href="$2" target="_blank" rel="noopener noreferrer">$2</a>');
  s = s.replace(/\*\*([^*]+)\*\*|__([^_]+)__/g, (_, a, b) => `<strong>${a || b}</strong>`);
  s = s.replace(/(^|[^\w*])\*([^*\s][^*]*)\*(?!\w)|(^|[^\w_])_([^_\s][^_]*)_(?!\w)/g, (m, p1, a, p2, b) => `${p1 ?? p2}<em>${a ?? b}</em>`);
  s = s.replace(/~~([^~]+)~~/g, '<del>$1</del>');
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${codes[+i]}</code>`);
}

export function renderMarkdown(src, { baseDir = '' } = {}) {
  const opts = { baseDir };
  const lines = src.replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let i = 0;
  const isBlock = (l) => /^(#{1,6}\s|```|>|\s*([-*+]|\d+[.)])\s|\s*([-*_]\s*){3,}$|\|)/.test(l);
  while (i < lines.length) {
    const l = lines[i];
    if (!l.trim()) { i++; continue; }
    let m;
    if ((m = /^```\s*([\w+-]*)/.exec(l))) {
      const buf = []; i++;
      while (i < lines.length && !/^```/.test(lines[i])) buf.push(lines[i++]);
      i++;
      out.push(`<pre class="md-code"><code>${highlight(buf.join('\n'), m[1] === 'javascript' ? 'js' : m[1] === 'typescript' ? 'ts' : m[1] === 'python' ? 'py' : m[1] === 'rust' ? 'rs' : m[1] === 'bash' || m[1] === 'shell' ? 'sh' : m[1])}</code></pre>`);
    } else if ((m = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(l))) { out.push(`<h${m[1].length}>${inline(m[2], opts)}</h${m[1].length}>`); i++; }
    else if (/^\s*([-*_]\s*){3,}$/.test(l)) { out.push('<hr>'); i++; }
    else if (/^>/.test(l)) {
      const buf = [];
      while (i < lines.length && /^>/.test(lines[i])) buf.push(lines[i++].replace(/^>\s?/, ''));
      out.push(`<blockquote>${renderMarkdown(buf.join('\n'), opts)}</blockquote>`);
    } else if (/^\s*([-*+]|\d+[.)])\s+/.test(l)) {
      const items = [];
      while (i < lines.length && (/^\s*([-*+]|\d+[.)])\s+/.test(lines[i]) || (/^\s+\S/.test(lines[i]) && items.length))) {
        const mm = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(lines[i]);
        if (mm) items.push({ indent: mm[1].replace(/\t/g, '  ').length, ord: /\d/.test(mm[2]), text: mm[3] });
        else items[items.length - 1].text += ' ' + lines[i].trim();
        i++;
      }
      let html = '';
      const stack = [];
      for (const it of items) {
        while (stack.length && stack[stack.length - 1].indent > it.indent) { html += `</li></${stack.pop().tag}>`; }
        const top = stack[stack.length - 1];
        if (!top || top.indent < it.indent) { const tag = it.ord ? 'ol' : 'ul'; stack.push({ indent: it.indent, tag }); html += `<${tag}>`; }
        else html += '</li>';
        const task = /^\[([ xX])\]\s+(.*)$/.exec(it.text);
        html += `<li>${task ? `<input type="checkbox" disabled ${task[1] !== ' ' ? 'checked' : ''}> ${inline(task[2], opts)}` : inline(it.text, opts)}`;
      }
      while (stack.length) html += `</li></${stack.pop().tag}>`;
      out.push(html);
    } else if (/^\|/.test(l) && /^\|?\s*:?-{2,}/.test(lines[i + 1] || '')) {
      const cells = (r) => r.replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
      const head = cells(l); i += 2;
      const rows = [];
      while (i < lines.length && /^\|/.test(lines[i])) rows.push(cells(lines[i++]));
      out.push(`<div class="md-table"><table><thead><tr>${head.map((h) => `<th>${inline(h, opts)}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${inline(c, opts)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`);
    } else {
      const buf = [];
      while (i < lines.length && lines[i].trim() && !(buf.length && isBlock(lines[i]))) buf.push(lines[i++]);
      out.push(`<p>${inline(buf.join(' '), opts)}</p>`);
    }
  }
  return out.join('\n');
}
