// A small regex-based syntax highlighter. Not a parser: good enough to make code readable.
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const re = (s) => s.replace(/[.*+?^${}()|[\]\\\/]/g, '\\$&');
const words = (s) => new Set(s.split(' '));

const JS = words('async await break case catch class const continue debugger default delete do else enum export extends false finally for from function if implements import in instanceof interface let new null of package private protected public return static super switch this throw true try typeof undefined var void while with yield as type readonly declare namespace abstract keyof');
const PY = words('and as assert async await break class continue def del elif else except False finally for from global if import in is lambda None nonlocal not or pass raise return True try while with yield self print match case');
const RS = words('as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while macro_rules');
const CLIKE = words('abstract auto bool boolean break byte case catch char class const continue default delete do double else enum explicit extends extern false final finally float for foreach friend func fn go goto if implements import in include inline instanceof int interface internal let long namespace native new nil null operator override package private protected public return sealed short signed sizeof static string struct super switch synchronized template this throw throws true try typedef typeof union unsigned using var virtual void volatile while yield defer chan select range fallthrough fun val when object companion open data lateinit suspend readonly abstract use function echo require');
const SH = words('if then else elif fi for while until do done case esac function in select time return exit export local readonly declare set unset echo cd ls rm cp mv mkdir cat grep sed awk git npm cargo make source alias shift break continue true false Write-Host param foreach switch');
const SQL = words('select from where and or not insert into values update set delete create table drop alter add column index primary key foreign references join left right inner outer full on group by order having limit offset union all distinct as case when then else end null is in like between exists count sum avg min max asc desc with view if begin commit rollback transaction default unique check constraint');
const CONST = words('true false null none nil undefined yes no on off True False None');

const LANGS = {
  js: { line: ['//'], block: [['/*', '*/']], quotes: ['"', "'", '`'], kw: JS },
  py: { line: ['#'], quotes: ['"""', "'''", '"', "'"], kw: PY },
  rs: { line: ['//'], block: [['/*', '*/']], quotes: ['"'], char: true, kw: RS },
  c: { line: ['//'], block: [['/*', '*/']], quotes: ['"', "'"], kw: CLIKE },
  sh: { line: ['#', 'REM ', '::'], quotes: ['"', "'"], kw: SH, vars: true },
  sql: { line: ['--'], block: [['/*', '*/']], quotes: ["'", '"'], kw: SQL, ci: true },
  json: { quotes: ['"'], kw: CONST, keys: true },
  css: { block: [['/*', '*/']], quotes: ['"', "'"], css: true, kw: new Set() },
  html: { block: [['<!--', '-->']], quotes: ['"', "'"], markup: true, kw: new Set() },
  yaml: { line: ['#'], quotes: ['"', "'"], kw: CONST, yaml: true },
  ini: { line: [';', '#'], quotes: ['"', "'"], kw: CONST, yaml: true },
  rb: { line: ['#'], quotes: ['"', "'"], kw: words('def end class module if elsif else unless while until for in do return yield begin rescue ensure require include extend attr_accessor puts nil true false self then case when lambda proc') },
};
const EXT = {};
const map = (l, s) => s.split(' ').forEach((e) => { EXT[e] = l; });
map('js', 'js mjs cjs jsx ts tsx json5 vue svelte'); map('py', 'py pyw'); map('rs', 'rs'); map('c', 'c h cpp cc hpp cs java go swift kt kts php dart scala zig proto graphql gradle');
map('sh', 'sh bash zsh fish ps1 psm1 bat cmd'); map('sql', 'sql'); map('json', 'json jsonc'); map('css', 'css scss sass less');
map('html', 'html htm xml svg plist xaml'); map('yaml', 'yaml yml toml'); map('ini', 'ini cfg conf env properties'); map('rb', 'rb lua pl r ex exs');

const cache = new Map();

function compile(cfg) {
  const parts = [];
  if (cfg.markup) parts.push('(?<c>' + cfg.block.map(([a, b]) => `${re(a)}[\\s\\S]*?(?:${re(b)}|$)`).join('|') + ')', '(?<t></?[A-Za-z][\\w:.-]*|/?>)', '(?<a>[A-Za-z_:][\\w:.-]*(?=\\s*=))');
  else {
    const c = [];
    (cfg.block || []).forEach(([a, b]) => c.push(`${re(a)}[\\s\\S]*?(?:${re(b)}|$)`));
    (cfg.line || []).forEach((l) => c.push(`${re(l)}[^\\n]*`));
    if (c.length) parts.push(`(?<c>${c.join('|')})`);
  }
  if (cfg.quotes) {
    const q = cfg.quotes.map((x) => {
      if (x.length === 3) return `${re(x)}[\\s\\S]*?(?:${re(x)}|$)`;
      if (x === '`') return '`(?:\\\\[\\s\\S]|[^`\\\\])*`?';
      if (x === "'" && cfg.char) return "'(?:\\\\.|[^'\\\\\\n])'";
      return `${re(x)}(?:\\\\.|[^${re(x)}\\\\\\n])*${re(x)}?`;
    });
    parts.push(`(?<s>${q.join('|')})`);
  }
  if (cfg.css) parts.push('(?<k>@[\\w-]+)', '(?<n>#[\\da-fA-F]{3,8}\\b|-?\\d*\\.?\\d+(?:px|em|rem|%|vh|vw|s|ms|deg|fr)?)', '(?<a>[\\w-]+(?=\\s*:))');
  else if (cfg.yaml) parts.push('(?<a>^[ \\t-]*[\\w."\'\\[\\]-]+(?=\\s*[:=]))', '(?<n>\\b-?\\d[\\d_.]*\\b)', '(?<w>[A-Za-z_][\\w-]*)');
  else if (!cfg.markup) {
    if (cfg.vars) parts.push('(?<t>\\$\\{?[A-Za-z_][\\w]*\\}?|\\$[0-9@#?*!$])');
    parts.push('(?<n>\\b(?:0x[\\da-fA-F_]+|\\d[\\d_]*(?:\\.\\d+)?(?:[eE][+-]?\\d+)?)\\b)', '(?<w>[A-Za-z_$][\\w$]*)');
  }
  return new RegExp(parts.join('|'), 'gm' + (cfg.ci ? 'i' : ''));
}

export function highlight(code, ext) {
  const cfg = LANGS[EXT[(ext || '').toLowerCase()]];
  if (!cfg || code.length > 400_000) return esc(code);
  let rx = cache.get(cfg);
  if (!rx) { rx = compile(cfg); cache.set(cfg, rx); }
  rx.lastIndex = 0;
  let out = '', at = 0, m;
  const span = (cls, s) => `<span class="tk-${cls}">${esc(s)}</span>`;
  while ((m = rx.exec(code))) {
    if (m[0] === '') { rx.lastIndex++; continue; }
    out += esc(code.slice(at, m.index));
    at = m.index + m[0].length;
    const g = m.groups;
    if (g.c !== undefined) out += span('c', m[0]);
    else if (g.s !== undefined) {
      if (cfg.keys && /^\s*:/.test(code.slice(at, at + 40))) out += span('a', m[0]); else out += span('s', m[0]);
    } else if (g.t !== undefined) out += span('t', m[0]);
    else if (g.a !== undefined) out += span('a', m[0]);
    else if (g.k !== undefined) out += span('k', m[0]);
    else if (g.n !== undefined) out += span('n', m[0]);
    else if (g.w !== undefined) {
      const w = cfg.ci ? m[0].toLowerCase() : m[0];
      if (cfg.kw.has(w)) out += span(CONST.has(m[0]) ? 'n' : 'k', m[0]);
      else if (code[at] === '(' && !cfg.yaml) out += span('f', m[0]);
      else if (/^[A-Z][a-z]/.test(m[0]) && !cfg.yaml) out += span('t', m[0]);
      else out += esc(m[0]);
    } else out += esc(m[0]);
  }
  return out + esc(code.slice(at));
}
export const canHighlight = (ext) => !!EXT[(ext || '').toLowerCase()];
