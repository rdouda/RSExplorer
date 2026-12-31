import { html } from '/vendor/preact.js';

/* ------------------------------ interface icons ---------------------------
   24×24, 1.7px strokes, round caps. Paths only: keeps the bundle tiny. */
const P = {
  back: 'M19 12H5m7-7-7 7 7 7', forward: 'M5 12h14m-7-7 7 7-7 7', up: 'M12 19V5m-7 7 7-7 7 7', down: 'M12 5v14m7-7-7 7-7-7',
  refresh: 'M21 12a9 9 0 1 1-3-6.7L21 8M21 3v5h-5',
  search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zm10 17-4.3-4.3',
  close: 'M18 6 6 18M6 6l12 12', plus: 'M12 5v14M5 12h14', minus: 'M5 12h14',
  chevR: 'm9 18 6-6-6-6', chevD: 'm6 9 6 6 6-6', chevL: 'm15 18-6-6 6-6', chevU: 'm18 15-6-6-6 6',
  home: 'm3 10 9-7 9 7v10a1 1 0 0 1-1 1h-5v-7H9v7H4a1 1 0 0 1-1-1z',
  folder: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
  folderPlus: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM12 10.5v5m-2.5-2.5h5',
  filePlus: 'M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8zM14 3v5h5M12 12v6m-3-3h6',
  file: 'M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8zM14 3v5h5',
  copy: 'M11 9h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-8a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2zM5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1',
  cut: 'M6 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM20 4 8.1 15.9M14.5 14.5 20 20M8.1 8.1 12 12',
  paste: 'M9 3h6v3H9zM8 4.5H6a2 2 0 0 0-2 2V20a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V6.5a2 2 0 0 0-2-2h-2',
  rename: 'M17 3a2.8 2.8 0 0 1 4 4L7.5 20.5 2 22l1.5-5.5z',
  trash: 'M3 6h18M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2m3 0-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6M10 11v6M14 11v6',
  download: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3',
  upload: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M17 8l-5-5-5 5M12 3v12',
  archive: 'M3 4h18v4H3zM5 8v11a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8M10 12h4',
  star: 'm12 2.5 3.1 6.2 6.9 1-5 4.8 1.2 6.8-6.2-3.3-6.2 3.3L8 14.5l-5-4.8 6.9-1z',
  tag: 'M20.6 13.4 13.4 20.6a2 2 0 0 1-2.8 0L3 13V3h10l7.6 7.6a2 2 0 0 1 0 2.8zM7.5 7.5h.01',
  eye: 'M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12zM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
  eyeOff: 'M10.7 5.1A10 10 0 0 1 12 5c6.4 0 10 7 10 7a17 17 0 0 1-2.2 3.2M6.6 6.6A17 17 0 0 0 2 12s3.6 7 10 7a10 10 0 0 0 5.4-1.6M2 2l20 20M9.9 9.9a3 3 0 0 0 4.2 4.2',
  sidebar: 'M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zM9 3v18',
  panelR: 'M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zM15 3v18',
  split: 'M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zM12 3v18',
  grid: 'M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z',
  list: 'M4 6h16M4 12h16M4 18h16',
  rows: 'M4 5h16M4 9.5h16M4 14h16M4 18.5h16',
  sort: 'M3 6h13M3 12h9M3 18h5M17 10v10m0 0 3-3m-3 3-3-3',
  filter: 'M22 3H2l8 9.5V19l4 2v-8.5z',
  sliders: 'M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6',
  terminal: 'm4 17 6-6-6-6M12 19h8',
  code: 'm16 18 6-6-6-6M8 6l-6 6 6 6',
  pin: 'M12 17v5M9 10.8a2 2 0 0 1-1.1 1.8l-1.8.9A2 2 0 0 0 5 15.2V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.8a2 2 0 0 0-1.1-1.8l-1.8-.9a2 2 0 0 1-1.1-1.8V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z',
  drive: 'M22 12H2M5.5 5.1 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.5-6.9A2 2 0 0 0 16.7 4H7.3a2 2 0 0 0-1.8 1.1zM6 16h.01M10 16h.01',
  usb: 'M7 10h10v9a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2zM9 10V3h6v7M11 6h.01M13 6h.01',
  pie: 'M21.2 15.9A10 10 0 1 1 8 2.8M22 12A10 10 0 0 0 12 2v10z',
  sparkles: 'm12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3z',
  clock: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM12 6v6l4 2',
  info: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM12 16v-4M12 8h.01',
  check: 'M20 6 9 17l-5-5',
  alert: 'm21.7 18-8-14a2 2 0 0 0-3.4 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.7-3zM12 9v4M12 17h.01',
  undo: 'M3 7v6h6M21 17a9 9 0 0 0-15-6.7L3 13', redo: 'M21 7v6h-6M3 17a9 9 0 0 1 15-6.7L21 13',
  external: 'M15 3h6v6M10 14 21 3M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6',
  more: 'M12 12h.01M19 12h.01M5 12h.01',
  hash: 'M4 9h16M4 15h16M10 3 8 21M16 3l-2 18',
  link: 'M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7',
  lock: 'M5 11h14a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1v-8a1 1 0 0 1 1-1zM8 11V7a4 4 0 0 1 8 0v4',
  keyboard: 'M3 6h18a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1zM6 10h.01M10 10h.01M14 10h.01M18 10h.01M7 14h10',
  layers: 'm12 2 10 5-10 5L2 7zM2 17l10 5 10-5M2 12l10 5 10-5',
  image: 'M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zM9 10a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3zM21 15l-5-5L5 21',
  play: 'M6 4l14 8-14 8z', prev: 'M6 5v14M19 5 9 12l10 7z', next: 'M18 5v14M5 5l10 7-10 7z',
  shuffle: 'm18 14 4 4-4 4M18 2l4 4-4 4M2 18h2a4 4 0 0 0 3.3-1.7l5.4-8.6A4 4 0 0 1 16 6h6M2 6h2a4 4 0 0 1 3.3 1.7M22 18h-6a4 4 0 0 1-3.3-1.7l-.5-.8', pause: 'M6 4h4v16H6zM14 4h4v16h-4z',
  volume: 'M11 5 6 9H2v6h4l5 4zM15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13', mute: 'M11 5 6 9H2v6h4l5 4zM22 9l-6 6M16 9l6 6',
  expand: 'M8 3H5a2 2 0 0 0-2 2v3M16 3h3a2 2 0 0 1 2 2v3M8 21H5a2 2 0 0 1-2-2v-3M16 21h3a2 2 0 0 0 2-2v-3', pip: 'M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1zM13 12h5v4h-5z',
  loop: 'm17 2 4 4-4 4M3 11V9a3 3 0 0 1 3-3h15M7 22l-4-4 4-4M21 13v2a3 3 0 0 1-3 3H3',
  winMin: 'M5 12h14', winMax: 'M5.5 5.5h13v13h-13z', winRestore: 'M5 9h10v10H5zM9 9V5h10v10h-4',
  trendUp: 'm3 17 6-6 4 4 8-8M15 7h6v6', shield: 'M12 3l8 3v6c0 4.6-3.2 8-8 9.5C7.2 20 4 16.6 4 12V6zM9 12l2 2 4-4',
  windows: 'M4 5.5 11 4.5V11.5H4zM13 4.2 21 3v8.5h-8zM4 13h7v7l-7-1zM13 13h8v8.500l-8-1.200z', app: 'M4 4h16v16H4zM4 9h16',
  sun: 'M12 17a5 5 0 1 0 0-10 5 5 0 0 0 0 10zM12 1v2M12 21v2M4.2 4.2l1.4 1.4M18.4 18.4l1.4 1.4M1 12h2M21 12h2M4.2 19.8l1.4-1.4M18.4 5.6l1.4-1.4',
  moon: 'M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z',
  swap: 'M16 3l4 4-4 4M20 7H4M8 21l-4-4 4-4M4 17h16',
  compass: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM16 8l-2 6-6 2 2-6z',
  extract: 'M3 4h18v4H3zM5 8v11a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8M12 11v6m-3-3 3 3 3-3',
  wand: 'm15 4 1 2 2 1-2 1-1 2-1-2-2-1 2-1zM3 21 15 9l-2-2L1 19zM19 14l.7 1.3L21 16l-1.3.7L19 18l-.7-1.3L17 16l1.3-.7z',
  checkSq: 'M9 11l3 3 8-8M20 12v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h9',
  spinner: 'M21 12a9 9 0 1 1-6.2-8.6',
  clipboardList: 'M9 3h6v3H9zM8 4.5H6a2 2 0 0 0-2 2V20a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V6.5a2 2 0 0 0-2-2h-2M9 12h6M9 16h6',
  database: 'M12 8c4.4 0 8-1.3 8-3s-3.6-3-8-3-8 1.3-8 3 3.6 3 8 3zM4 5v14c0 1.7 3.6 3 8 3s8-1.3 8-3V5M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3',
};
const FILLED = new Set(['play', 'pause']);

export function Icon({ n, size = 16, class: c, style, fill }) {
  const d = P[n] || P.file;
  const filled = fill ?? FILLED.has(n);
  return html`<svg class=${'i' + (c ? ' ' + c : '')} style=${style} viewBox="0 0 24 24" width=${size} height=${size}
    fill=${filled ? 'currentColor' : 'none'} stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"
    aria-hidden="true"><path d=${d} /></svg>`;
}

/* --------------------------------- kinds ---------------------------------- */

const set = (s) => new Set(s.split(' '));
const KINDS = {
  image: { label: 'Image', exts: set('jpg jpeg png gif webp bmp svg ico avif tif tiff heic heif cr2 nef arw dng raw psd') },
  video: { label: 'Video', exts: set('mp4 mkv mov avi webm wmv flv m4v mpg mpeg 3gp ogv mts') },
  audio: { label: 'Audio', exts: set('mp3 wav flac aac ogg oga m4a wma opus aiff aif mid midi') },
  pdf: { label: 'PDF', exts: set('pdf') },
  doc: { label: 'Document', exts: set('doc docx odt rtf pages wpd') },
  sheet: { label: 'Spreadsheet', exts: set('xls xlsx xlsm ods csv tsv numbers') },
  slide: { label: 'Presentation', exts: set('ppt pptx odp key') },
  code: { label: 'Code', exts: set('js mjs cjs jsx ts tsx py pyw rs go java c h cpp cc hpp cs php rb swift kt kts lua pl r scala dart vue svelte html htm css scss sass less sh bash zsh fish ps1 psm1 bat cmd sql graphql proto gradle make cmake zig nim ex exs erl hs clj') },
  text: { label: 'Text', exts: set('txt log md markdown rst nfo adoc org tex') },
  data: { label: 'Data', exts: set('json jsonc json5 xml yaml yml toml ini cfg conf env properties plist sqlite sqlite3 db mdb parquet lock') },
  archive: { label: 'Archive', exts: set('zip rar 7z tar gz tgz bz2 tbz tbz2 xz txz zst tzst lzma lzh lha iso cab dmg jar') },
  exe: { label: 'Application', exts: set('exe msi dll app apk deb rpm appimage com sys') },
  font: { label: 'Font', exts: set('ttf otf woff woff2 eot') },
  ebook: { label: 'E-book', exts: set('epub mobi azw3 fb2 djvu') },
  game: { label: 'Program data', exts: set('pak ucas utoc vpk rpf wad bnk pck bsa ba2 bundle assets ress resource forge uasset umap ubulk bdt arc dds wem fsb mca') },
};
export const KIND_ORDER = ['image', 'video', 'audio', 'pdf', 'doc', 'sheet', 'slide', 'code', 'text', 'data', 'archive', 'exe', 'font', 'ebook', 'game', 'other'];
export const KIND_LABEL = Object.fromEntries([...Object.entries(KINDS).map(([k, v]) => [k, v.label]), ['other', 'Other'], ['packed', 'Caches & packages']]);
/* Charts tell at most seven things apart, always in this order and these colours
   (validated for colour blindness); the last two are neutral greys. */
export const GROUPS = [
  { g: 'video', label: 'Video', kinds: ['video'] },
  { g: 'app', label: 'Programs and games', kinds: ['exe', 'game'] },
  { g: 'image', label: 'Pictures', kinds: ['image'] },
  { g: 'archive', label: 'Archives', kinds: ['archive'] },
  { g: 'audio', label: 'Audio', kinds: ['audio'] },
  { g: 'doc', label: 'Documents', kinds: ['pdf', 'doc', 'sheet', 'slide', 'text', 'ebook'] },
  { g: 'code', label: 'Code and data', kinds: ['code', 'data', 'font'] },
  { g: 'packed', label: 'Caches, packages', kinds: ['packed'] },
  { g: 'other', label: 'Other files', kinds: ['other'] },
];
/** Sums per kind from the server → sums per group, in the fixed order. */
export function groupKinds(kinds) {
  return GROUPS.map((g) => (kinds || []).filter((k) => g.kinds.includes(k.k)).reduce((r, k) => ({ ...r, size: r.size + k.size, count: r.count + k.count }), { ...g, size: 0, count: 0 })).filter((g) => g.count > 0);
}

export const kindExts = (k) => [...(KINDS[k]?.exts || [])];

export function kindOfExt(ext) {
  ext = (ext || '').toLowerCase();
  for (const k in KINDS) if (KINDS[k].exts.has(ext)) return k;
  return 'other';
}
export const kindOf = (e) => (e.isDir ? 'folder' : kindOfExt(e.ext));
export const kindColor = (k) => `var(--c-${k === 'folder' ? 'other' : k})`;

const NAMES = {
  jpg: 'JPEG image', jpeg: 'JPEG image', png: 'PNG image', gif: 'GIF image', webp: 'WebP image', svg: 'SVG image', ico: 'Icon', heic: 'HEIC image', psd: 'Photoshop file',
  mp4: 'MP4 video', mkv: 'Matroska video', mov: 'QuickTime video', avi: 'AVI video', webm: 'WebM video',
  mp3: 'MP3 audio', wav: 'WAV audio', flac: 'FLAC audio', m4a: 'M4A audio', ogg: 'Ogg audio',
  pdf: 'PDF document', txt: 'Text document', md: 'Markdown document', log: 'Log file', rtf: 'Rich text',
  doc: 'Word document', docx: 'Word document', odt: 'OpenDocument text', xls: 'Excel spreadsheet', xlsx: 'Excel spreadsheet', csv: 'CSV file', tsv: 'TSV file',
  ppt: 'PowerPoint slides', pptx: 'PowerPoint slides', zip: 'ZIP archive', rar: 'RAR archive', '7z': '7-Zip archive', tar: 'TAR archive', gz: 'GZip archive', iso: 'Disc image',
  exe: 'Application', msi: 'Installer', dll: 'Library', bat: 'Batch script', ps1: 'PowerShell script', sh: 'Shell script',
  js: 'JavaScript', mjs: 'JavaScript module', ts: 'TypeScript', tsx: 'TypeScript React', jsx: 'JavaScript React', json: 'JSON', xml: 'XML', yaml: 'YAML', yml: 'YAML', toml: 'TOML',
  py: 'Python script', rs: 'Rust source', go: 'Go source', java: 'Java source', c: 'C source', h: 'C header', cpp: 'C++ source', cs: 'C# source', php: 'PHP script', rb: 'Ruby script',
  html: 'HTML document', htm: 'HTML document', css: 'Stylesheet', scss: 'Sass stylesheet', sql: 'SQL script', ttf: 'TrueType font', otf: 'OpenType font', woff2: 'Web font', epub: 'E-book',
};
export function typeName(e) {
  if (e.isDir) return 'Folder';
  if (!e.ext) return 'File';
  return NAMES[e.ext] || `${e.ext.toUpperCase()} file`;
}

/** Archives we can look into and unpack ourselves. */
export const isArchive = (e) => !e.isDir && kindOfExt(e.ext) === 'archive' && e.ext !== 'dmg';

/** How should the previewer treat this file? */
export function previewKind(e) {
  const x = e.ext;
  const k = kindOfExt(x);
  if (k === 'image') return ['psd', 'tif', 'tiff', 'heic', 'heif', 'cr2', 'nef', 'arw', 'dng', 'raw'].includes(x) ? 'picture' : 'image';
  if (k === 'video') return ['mts', 'avi', 'wmv', 'flv', 'mpg', 'mpeg', '3gp'].includes(x) ? 'picture' : 'video';
  if (k === 'audio') return ['mid', 'midi', 'wma', 'aiff', 'aif'].includes(x) ? 'other' : 'audio';
  if (x === 'pdf') return 'pdf';
  if (x === 'md' || x === 'markdown') return 'markdown';
  if (x === 'csv' || x === 'tsv') return 'csv';
  if (x === 'json' || x === 'jsonc') return 'json';
  if (isArchive(e)) return 'archive';
  if (['doc', 'slide', 'sheet', 'exe'].includes(k)) return 'picture'; // Windows may have a thumbnail
  if (['archive', 'font', 'ebook', 'game'].includes(k)) return 'other';
  return 'text'; // code, text, data and unknown extensions are probed as text
}

/* ---------------------------------- icons --------------------------------- */

const GLYPH = {
  image: 'M8 17.5l2.6-3.2 1.8 2 1.4-1.6 2.2 2.8zM9.6 11.6a.9.9 0 1 0 0 .01',
  video: 'M10.2 11.6v5.2l4.4-2.6z',
  audio: 'M10.6 17.2a1.3 1.3 0 1 1 0-.01M11.9 16.6v-5l3.2.8',
  pdf: '', doc: 'M8.5 12h7M8.5 14.4h7M8.5 16.8h4.6', text: 'M8.5 12.4h7M8.5 14.8h7M8.5 17.2h4',
  sheet: 'M8 11.6h8v6H8zM8 14.6h8M12 11.6v6', slide: 'M8 11.6h8v4.6H8zM12 16.2v1.6M10.2 17.8h3.6',
  code: 'M10.4 12 8.2 14.4l2.2 2.4M13.6 12l2.2 2.4-2.2 2.4', data: 'M10 11.6c-1 0-1.2.6-1.2 1.3v.7c0 .6-.4.9-.8 1 .4.1.8.4.8 1v.7c0 .7.2 1.3 1.2 1.3M14 11.6c1 0 1.2.6 1.2 1.3v.7c0 .6.4.9.8 1-.4.1-.8.4-.8 1v.7c0 .7-.2 1.3-1.2 1.3',
  archive: 'M12 10.6v1.3m0 1.4v1.3m0 1.4v1.3m-1.1-4.2h2.2m-2.2 2.8h2.2', exe: 'M8.6 11.6h6.8v5.6H8.6zM8.6 13.6h6.8',
  font: '', game: '', ebook: 'M8.4 11.6c1.4-.5 2.6-.3 3.6.5v5.6c-1-.8-2.2-1-3.6-.5zM15.6 11.6c-1.4-.5-2.6-.3-3.6.5v5.6c1-.8 2.2-1 3.6-.5z', other: '',
};
const BADGE_TEXT = { font: 'Aa' };

export function FolderIcon({ size = 18, color, name }) {
  const style = color ? { '--fa': `var(--lbl-${color}, ${color})` } : null;
  const emblem = EMBLEM[(name || '').toLowerCase()];
  return html`<svg class="fi folder" style=${style} viewBox="0 0 24 24" width=${size} height=${size} aria-hidden="true">
    <path class="fb" d="M2.5 6.2A1.8 1.8 0 0 1 4.3 4.4h4.5c.5 0 .9.2 1.2.6l1.1 1.4h8.6a1.8 1.8 0 0 1 1.8 1.8V18a1.8 1.8 0 0 1-1.8 1.8H4.3A1.8 1.8 0 0 1 2.5 18z" />
    <path class="ff" d="M2.5 9.6A1.8 1.8 0 0 1 4.3 7.8h15.4a1.8 1.8 0 0 1 1.8 1.8V18a1.8 1.8 0 0 1-1.8 1.8H4.3A1.8 1.8 0 0 1 2.5 18z" />
    ${emblem && html`<path class="em" d=${emblem} fill="none" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />`}
  </svg>`;
}
const EMBLEM = {
  downloads: 'M12 11.2v5.4m-2.3-2.3 2.3 2.3 2.3-2.3', documents: 'M8.8 12.2h6.4M8.8 14.4h6.4M8.8 16.6h4',
  pictures: 'M8.4 17l2.4-3 1.7 1.9 1.3-1.5L16 17z', music: 'M11 16.8a1.2 1.2 0 1 1 0-.01M12.2 16.2v-4.4l2.8.7',
  videos: 'M10.4 11.8v4.8l4-2.4z', desktop: 'M8.4 11.6h7.2v4.2H8.4z', home: 'M8.6 14.4 12 11.6l3.4 2.8v2.4h-6.8z',
  src: 'M10.4 12.2 8.6 14.2l1.8 2M13.6 12.2l1.8 2-1.8 2', projects: 'M10.4 12.2 8.6 14.2l1.8 2M13.6 12.2l1.8 2-1.8 2',
};

export function FileIcon({ ext = '', size = 18, name }) {
  const k = kindOfExt(ext);
  const col = `var(--c-${k})`;
  const big = size >= 40;
  const label = (BADGE_TEXT[k] || (ext || '').slice(0, 4)).toUpperCase();
  const glyph = GLYPH[k];
  return html`<svg class="fi file" style=${{ '--k': col }} viewBox="0 0 24 24" width=${size} height=${size} aria-hidden="true">
    <path class="pg" d="M6.2 2.5h8L19.5 8v12.3a1.3 1.3 0 0 1-1.3 1.2H6.2a1.3 1.3 0 0 1-1.3-1.2V3.8a1.3 1.3 0 0 1 1.3-1.3z" />
    <path class="fd" d="M14.2 2.5V8h5.3z" />
    ${!big && glyph && html`<path class="gl" d=${glyph} fill="none" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" />`}
    ${!big && !glyph && label && html`<text class="gt" x="12.2" y="17" text-anchor="middle" font-size=${label.length > 2 ? 4.6 : 6}>${label}</text>`}
    ${/* Large: the symbol above, the name in its own band below. */''}
    ${big && html`<rect class="bd" x="4.9" y="15.2" width="14.6" height="4.8" rx="1" />
      <text class="bt" x="12.2" y="18.9" text-anchor="middle" font-size=${label.length > 3 ? 3.7 : 4.3}>${label || 'FILE'}</text>
      ${glyph && html`<path class="gl" d=${glyph} transform="translate(12.2 11.3) scale(.68) translate(-12 -14.4)" fill="none" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />`}`}
  </svg>`;
}

export function EntryIcon({ e, size = 18 }) {
  return e.isDir ? html`<${FolderIcon} size=${size} color=${e.label} name=${e.name} />` : html`<${FileIcon} ext=${e.ext} size=${size} />`;
}

export const LABELS = ['red', 'orange', 'yellow', 'green', 'blue', 'purple', 'gray'];
export const labelName = (c) => c[0].toUpperCase() + c.slice(1);
