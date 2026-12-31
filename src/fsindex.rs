//! The in-memory file index: a compact tree of every file and folder.
//!
//! Each entry is a fixed 40-byte node plus its name in one shared buffer, so a couple of
//! million files fit in RAM and a search is a linear scan that finishes in milliseconds.
//! Folder totals (size, files, folders) are kept up to date on every change, which makes
//! folder sizes and the storage map free.
//!
//! This module knows nothing about threads or the disk: `indexer.rs` feeds it listings.

use std::{
    collections::HashMap,
    io::{self, BufReader, BufWriter, Read, Write},
    path::Path,
};

pub const NONE: u32 = u32::MAX;

pub const DIR: u8 = 1;
pub const FREE: u8 = 2;
/// Contents are measured but not listed (`node_modules`, `.git`, caches…).
pub const OPAQUE: u8 = 4;
/// Belongs to an app rather than to the user. Ranked lower and left out of cleanup.
pub const NOISE: u8 = 8;
pub const HIDDEN: u8 = 16;
/// A lower-cased copy of the name is stored right after the name.
const LOWER: u8 = 32;
/// Cloud placeholder: takes no space on this disk, and reading it would download it.
pub const CLOUD: u8 = 64;
pub const LINK: u8 = 128;

/// File kinds, in the same order as `KIND_ORDER` in `static/js/lib/icons.js`.
pub const KINDS: [&str; 16] = [
    "image", "video", "audio", "pdf", "doc", "sheet", "slide", "code", "text", "data", "archive", "exe", "font", "ebook", "game", "other",
];
pub const K_GAME: u8 = 14;
pub const K_OTHER: u8 = 15;

pub fn kind_of_ext(ext: &str) -> u8 {
    match ext {
        "jpg" | "jpeg" | "png" | "gif" | "webp" | "bmp" | "svg" | "ico" | "avif" | "tif" | "tiff" | "heic" | "heif" | "cr2" | "nef" | "arw" | "dng" | "raw" | "psd" => 0,
        "mp4" | "mkv" | "mov" | "avi" | "webm" | "wmv" | "flv" | "m4v" | "mpg" | "mpeg" | "3gp" | "ogv" | "mts" => 1,
        "mp3" | "wav" | "flac" | "aac" | "ogg" | "oga" | "m4a" | "wma" | "opus" | "aiff" | "aif" | "mid" | "midi" => 2,
        "pdf" => 3,
        "doc" | "docx" | "odt" | "rtf" | "pages" | "wpd" => 4,
        "xls" | "xlsx" | "xlsm" | "ods" | "csv" | "tsv" | "numbers" => 5,
        "ppt" | "pptx" | "odp" | "key" => 6,
        "js" | "mjs" | "cjs" | "jsx" | "ts" | "tsx" | "py" | "pyw" | "rs" | "go" | "java" | "c" | "h" | "cpp" | "cc" | "hpp" | "cs" | "php" | "rb"
        | "swift" | "kt" | "kts" | "lua" | "pl" | "r" | "scala" | "dart" | "vue" | "svelte" | "html" | "htm" | "css" | "scss" | "sass" | "less"
        | "sh" | "bash" | "zsh" | "fish" | "ps1" | "psm1" | "bat" | "cmd" | "sql" | "pch" | "obj" | "lib" | "pdb" | "ilk" | "rlib" | "rmeta" | "map" | "graphql" | "proto" | "gradle" | "make" | "cmake" | "zig"
        | "nim" | "ex" | "exs" | "ipynb" | "usf" | "ush" => 7,
        "txt" | "log" | "md" | "markdown" | "rst" | "nfo" | "adoc" | "org" | "tex" => 8,
        "json" | "jsonc" | "json5" | "xml" | "yaml" | "yml" | "toml" | "ini" | "cfg" | "conf" | "env" | "properties" | "plist" | "sqlite"
        | "sqlite3" | "db" | "mdb" | "parquet" | "lock" | "gguf" | "safetensors" | "ckpt" | "onnx" | "pth" => 9,
        "zip" | "rar" | "7z" | "tar" | "gz" | "tgz" | "bz2" | "tbz" | "tbz2" | "xz" | "txz" | "zst" | "tzst" | "lzma" | "lzh" | "lha" | "iso" | "cab" | "dmg" | "jar" | "vhd" | "vhdx" | "vmdk" | "vdi" | "qcow2" => 10,
        "exe" | "msi" | "dll" | "app" | "apk" | "deb" | "rpm" | "appimage" | "com" | "sys" => 11,
        "ttf" | "otf" | "woff" | "woff2" | "eot" => 12,
        "epub" | "mobi" | "azw3" | "fb2" | "djvu" => 13,
        "pak" | "ucas" | "utoc" | "vpk" | "rpf" | "wad" | "bnk" | "pck" | "bsa" | "ba2" | "bundle" | "assets" | "ress" | "resource" | "forge" | "uasset" | "umap" | "ubulk"
        | "bdt" | "arc" | "dds" | "wem" | "fsb" | "mca" => K_GAME,
        _ => K_OTHER,
    }
}

/// Lower-cases without ever changing the byte length, so name offsets stay valid.
pub fn fold(s: &str) -> String {
    s.chars()
        .map(|c| {
            if c.is_ascii() { return c.to_ascii_lowercase(); }
            let mut l = c.to_lowercase();
            match (l.next(), l.next()) {
                (Some(x), None) if x.len_utf8() == c.len_utf8() => x,
                _ => c,
            }
        })
        .collect()
}

fn ext_from(name: &str) -> &str {
    match name.rfind('.') { Some(i) if i > 0 && name.len() - i <= 16 => &name[i + 1..], _ => "" }
}

#[derive(Clone, Copy)]
pub struct Node {
    /// Own size for a file, everything below for a folder.
    pub size: u64,
    name_off: u32,
    pub parent: u32,
    next: u32,
    first: u32,
    pub mtime: u32,
    pub files: u32,
    pub dirs: u32,
    name_len: u16,
    pub flags: u8,
    /// File kind; for an opaque folder, 1 once it has been measured.
    pub kind: u8,
}

impl Node {
    pub fn is_dir(&self) -> bool { self.flags & DIR != 0 }
    pub fn has(&self, f: u8) -> bool { self.flags & f != 0 }
    /// Bytes this entry really occupies on the disk.
    pub fn disk(&self) -> u64 { if self.flags & (DIR | CLOUD) == CLOUD { 0 } else { self.size } }
    fn file_count(&self) -> u32 { if self.is_dir() { self.files } else { 1 } }
    fn dir_count(&self) -> u32 { if self.is_dir() { self.dirs + 1 } else { 0 } }
}

/// One row of a folder listing, as read from disk.
#[derive(Clone, Debug, Default)]
pub struct Item {
    pub name: String,
    pub dir: bool,
    pub size: u64,
    pub mtime: u32,
    /// Any of HIDDEN, CLOUD, LINK.
    pub flags: u8,
}

#[derive(Default)]
pub struct Synced {
    pub changed: bool,
    /// Child folders to visit: (id, is new).
    pub subdirs: Vec<(u32, bool)>,
}

#[derive(Default)]
pub struct Index {
    pub nodes: Vec<Node>,
    names: Vec<u8>,
    free: Vec<u32>,
    pub roots: Vec<u32>,
    live: usize,
    /// Bumped on every change, so callers can tell whether cached results are stale.
    pub rev: u64,
}

const OPAQUE_ANYWHERE: [&str; 18] = [
    "node_modules", ".git", ".hg", ".svn", "__pycache__", ".venv", ".tox", ".mypy_cache", ".pytest_cache", ".gradle", ".terraform",
    ".yarn", ".pnpm-store", ".cache", ".next", "deriveddatacache", "$recycle.bin", "site-packages",
];
/// Only treated as caches inside app data, where nobody keeps documents.
const OPAQUE_IN_NOISE: [&str; 19] = [
    // Windows container images and installer payloads: copies of system files.
    "containers", "package cache",
    "cache", "caches", "cachestorage", "code cache", "gpucache", "service worker", "shadercache", "dawncache", "dawngraphitecache", "dawnwebgpucache",
    "inetcache", "temp", "blob_storage", "indexeddb", "cache2", "webcache", "npm-cache",
];
const NOISE_AT_ROOT: [&str; 8] = ["program files", "program files (x86)", "programdata", "perflogs", "recovery", "inetpub", "symbols", "msocache"];

impl Index {
    pub fn len(&self) -> usize { self.live }

    /* -------------------------------- reading ------------------------------- */

    pub fn name(&self, id: u32) -> &str {
        let n = &self.nodes[id as usize];
        let o = n.name_off as usize;
        // Names are only ever written from `&str`, so they are valid UTF-8.
        std::str::from_utf8(&self.names[o..o + n.name_len as usize]).unwrap_or("")
    }

    pub fn lower(&self, n: &Node) -> &[u8] {
        let (o, l) = (n.name_off as usize, n.name_len as usize);
        if n.flags & LOWER != 0 { &self.names[o + l..o + 2 * l] } else { &self.names[o..o + l] }
    }

    pub fn ext(&self, id: u32) -> &str {
        let n = &self.nodes[id as usize];
        if n.is_dir() { return ""; }
        ext_from(std::str::from_utf8(self.lower(n)).unwrap_or(""))
    }

    pub fn path(&self, id: u32) -> String {
        let mut chain = Vec::with_capacity(12);
        let mut cur = id;
        while cur != NONE { chain.push(cur); cur = self.nodes[cur as usize].parent; }
        let mut out = String::with_capacity(96);
        for (i, id) in chain.iter().rev().enumerate() {
            if i > 0 && !out.ends_with(['\\', '/']) { out.push(std::path::MAIN_SEPARATOR); }
            out.push_str(self.name(*id));
        }
        out
    }

    pub fn children(&self, id: u32) -> Children<'_> { Children { ix: self, cur: self.nodes[id as usize].first } }

    /// Visits everything below `id`.
    pub fn walk(&self, id: u32, mut f: impl FnMut(u32, &Node)) {
        let mut stack = vec![id];
        while let Some(d) = stack.pop() {
            for c in self.children(d) {
                let n = &self.nodes[c as usize];
                f(c, n);
                if n.is_dir() { stack.push(c); }
            }
        }
    }

    pub fn child(&self, dir: u32, folded: &str) -> Option<u32> {
        self.children(dir).find(|c| self.lower(&self.nodes[*c as usize]) == folded.as_bytes())
    }

    /// The root a path belongs to, and the rest of the path.
    fn split_root<'a>(&self, folded: &'a str) -> Option<(u32, &'a str)> {
        self.roots.iter().filter_map(|r| {
            let root = std::str::from_utf8(self.lower(&self.nodes[*r as usize])).ok()?;
            let rest = folded.strip_prefix(root).or_else(|| if root.trim_end_matches(['\\', '/']) == folded { Some("") } else { None })?;
            if !rest.is_empty() && !root.ends_with(['\\', '/']) && !rest.starts_with(['\\', '/']) { return None; }
            Some((*r, rest))
        }).max_by_key(|(r, _)| self.nodes[*r as usize].name_len)
    }

    pub fn find(&self, path: &str) -> Option<u32> { self.nearest(path).and_then(|(id, exact)| exact.then_some(id)) }

    /// The deepest indexed ancestor of `path` (or the entry itself, with `true`).
    pub fn nearest(&self, path: &str) -> Option<(u32, bool)> {
        let f = fold(path);
        let (mut cur, rest) = self.split_root(&f)?;
        for part in rest.split(['\\', '/']).filter(|p| !p.is_empty()) {
            match self.child(cur, part) { Some(c) => cur = c, None => return Some((cur, false)) }
        }
        Some((cur, true))
    }

    /// True when the listing below `path` is complete enough to answer from memory.
    pub fn covers(&self, path: &str) -> Option<u32> {
        self.find(path).filter(|id| {
            let n = &self.nodes[*id as usize];
            n.is_dir() && !n.has(OPAQUE)
        })
    }

    pub fn is_below(&self, mut id: u32, ancestor: u32) -> bool {
        while id != NONE { if id == ancestor { return true; } id = self.nodes[id as usize].parent; }
        false
    }

    /* -------------------------------- writing ------------------------------- */

    fn push_name(&mut self, name: &str) -> (u32, u16, u8) {
        let name = if name.len() > u16::MAX as usize { "?" } else { name };
        let off = self.names.len() as u32;
        self.names.extend_from_slice(name.as_bytes());
        let low = fold(name);
        let mut fl = 0;
        if low != name { self.names.extend_from_slice(low.as_bytes()); fl = LOWER; }
        (off, name.len() as u16, fl)
    }

    fn alloc(&mut self, n: Node) -> u32 {
        self.live += 1;
        if let Some(id) = self.free.pop() { self.nodes[id as usize] = n; return id; }
        self.nodes.push(n);
        self.nodes.len() as u32 - 1
    }

    pub fn add_root(&mut self, path: &str) -> u32 {
        if let Some(r) = self.roots.iter().find(|r| fold(self.name(**r)) == fold(path)) { return *r; }
        let (name_off, name_len, lf) = self.push_name(path);
        let id = self.alloc(Node { size: 0, name_off, parent: NONE, next: NONE, first: NONE, mtime: 0, files: 0, dirs: 0, name_len, flags: DIR | lf, kind: 0 });
        self.roots.push(id);
        self.rev += 1;
        id
    }

    pub fn remove_root(&mut self, id: u32) {
        self.roots.retain(|r| *r != id);
        self.release(id);
        self.rev += 1;
    }

    fn classify(&self, parent: u32, folded: &str, it: &Item) -> u8 {
        if !it.dir { return self.nodes[parent as usize].flags & NOISE; }
        let p = &self.nodes[parent as usize];
        let mut f = p.flags & NOISE;
        if folded.starts_with(['.', '$']) || folded == "appdata" || it.flags & HIDDEN != 0
            || (p.parent == NONE && NOISE_AT_ROOT.contains(&folded)) { f |= NOISE; }
        if it.flags & LINK == 0 && (OPAQUE_ANYWHERE.contains(&folded) || (p.flags & NOISE != 0 && OPAQUE_IN_NOISE.contains(&folded))) { f |= OPAQUE | NOISE; }
        f
    }

    /// Creates a detached child; the caller links it and updates the totals.
    fn make(&mut self, parent: u32, it: &Item, unreal: bool) -> u32 {
        let folded = fold(&it.name);
        let mut class = self.classify(parent, &folded, it);
        if unreal && it.dir && matches!(folded.as_str(), "intermediate" | "binaries") { class |= OPAQUE | NOISE; }
        let (name_off, name_len, lf) = self.push_name(&it.name);
        self.alloc(Node {
            size: if it.dir { 0 } else { it.size }, name_off, parent, next: NONE, first: NONE, mtime: it.mtime, files: 0, dirs: 0, name_len,
            flags: lf | class | it.flags | if it.dir { DIR } else { 0 },
            kind: if it.dir { 0 } else { kind_of_ext(ext_from(&folded)) },
        })
    }

    fn bump(&mut self, mut id: u32, size: i64, files: i64, dirs: i64) {
        if size == 0 && files == 0 && dirs == 0 { return; }
        while id != NONE {
            let n = &mut self.nodes[id as usize];
            n.size = (n.size as i64 + size).max(0) as u64;
            n.files = (n.files as i64 + files).max(0) as u32;
            n.dirs = (n.dirs as i64 + dirs).max(0) as u32;
            id = n.parent;
        }
    }

    /// Frees `id` and everything below it (links and totals are the caller's job).
    fn release(&mut self, id: u32) {
        let mut stack = vec![id];
        while let Some(i) = stack.pop() {
            let mut c = self.nodes[i as usize].first;
            while c != NONE { stack.push(c); c = self.nodes[c as usize].next; }
            let n = &mut self.nodes[i as usize];
            n.flags = FREE; n.first = NONE; n.next = NONE; n.parent = NONE; n.size = 0;
            self.free.push(i);
            self.live -= 1;
        }
    }

    fn same_name(&self, id: u32, name: &str) -> bool {
        let n = &self.nodes[id as usize];
        n.name_len as usize == name.len() && self.name(id) == name
    }

    fn set_name(&mut self, id: u32, name: &str) {
        let (off, len, lf) = self.push_name(name);
        let k = kind_of_ext(ext_from(&fold(name)));
        let n = &mut self.nodes[id as usize];
        n.name_off = off; n.name_len = len; n.flags = (n.flags & !LOWER) | lf;
        if !n.is_dir() { n.kind = k; }
    }

    /// Makes the children of `dir` match `items`, touching only what differs.
    pub fn sync(&mut self, dir: u32, items: &[Item]) -> Synced {
        let mut out = Synced::default();
        // Next to an Unreal project file, these folders hold build output.
        let unreal = items.iter().any(|i| i.name.ends_with(".uproject") || i.name.ends_with(".uplugin"));

        // Which existing child (if any) is each item?
        let old: Vec<u32> = self.children(dir).collect();
        let mut matched: Vec<u32> = Vec::with_capacity(items.len());
        let aligned = old.len() == items.len()
            && old.iter().zip(items).all(|(c, it)| self.nodes[*c as usize].is_dir() == it.dir && self.same_name(*c, &it.name));
        if aligned {
            matched.extend_from_slice(&old);
        } else {
            let by_name: HashMap<&[u8], u32> = old.iter().map(|c| (self.lower(&self.nodes[*c as usize]), *c)).collect();
            // `insert` guards against case-sensitive folders holding both `A` and `a`.
            let mut kept = std::collections::HashSet::new();
            for it in items {
                let hit = by_name.get(fold(&it.name).as_bytes()).copied().filter(|c| self.nodes[*c as usize].is_dir() == it.dir && kept.insert(*c));
                matched.push(hit.unwrap_or(NONE));
            }
            let gone: Vec<u32> = old.iter().copied().filter(|c| !kept.contains(c)).collect();

            // One folder vanished and another appeared with the same timestamp: it was renamed.
            let gone_dirs: Vec<u32> = gone.iter().copied().filter(|c| self.nodes[*c as usize].is_dir()).collect();
            let new_dirs: Vec<usize> = (0..items.len()).filter(|i| matched[*i] == NONE && items[*i].dir).collect();
            let mut renamed = NONE;
            if let ([g], [n]) = (&gone_dirs[..], &new_dirs[..]) {
                let was = self.nodes[*g as usize];
                let class = self.classify(dir, &fold(&items[*n].name), &items[*n]);
                if was.mtime == items[*n].mtime && was.first != NONE && (was.flags ^ class) & (OPAQUE | NOISE) == 0 { renamed = *g; matched[*n] = *g; }
            }
            for g in gone {
                if g == renamed { continue; }
                let n = self.nodes[g as usize];
                self.bump(dir, -(n.disk() as i64), -(n.file_count() as i64), -(n.dir_count() as i64));
                self.release(g);
            }
            out.changed = true;
        }

        let (mut ds, mut df, mut dd) = (0i64, 0i64, 0i64);
        let mut prev = NONE;
        for (i, it) in items.iter().enumerate() {
            let mut id = matched[i];
            let mut is_new = false;
            if id == NONE {
                id = self.make(dir, it, unreal);
                is_new = true;
                let n = self.nodes[id as usize];
                ds += n.disk() as i64; df += n.file_count() as i64; dd += n.dir_count() as i64;
            } else {
                if !aligned && !self.same_name(id, &it.name) { self.set_name(id, &it.name); }
                let n = &mut self.nodes[id as usize];
                let was = n.disk() as i64;
                let keep = HIDDEN | CLOUD | LINK;
                if n.mtime != it.mtime || (!it.dir && n.size != it.size) || n.flags & keep != it.flags {
                    if n.mtime != it.mtime && n.has(OPAQUE) { n.kind = 0; } // measure again
                    n.mtime = it.mtime;
                    n.flags = (n.flags & !keep) | it.flags;
                    if !it.dir { n.size = it.size; }
                    out.changed = true;
                }
                ds += n.disk() as i64 - was;
            }
            if !aligned {
                self.nodes[id as usize].next = NONE;
                if prev == NONE { self.nodes[dir as usize].first = id } else { self.nodes[prev as usize].next = id }
                prev = id;
            }
            if it.dir && it.flags & LINK == 0 { out.subdirs.push((id, is_new)); }
        }
        if items.is_empty() { self.nodes[dir as usize].first = NONE; }
        self.bump(dir, ds, df, dd);
        if out.changed { self.rev += 1; }
        out
    }

    /// Makes sure `path` exists in the tree without listing its ancestors.
    pub fn ensure(&mut self, path: &str) -> Option<u32> {
        let (mut cur, rest_len) = { let f = fold(path); let (r, rest) = self.split_root(&f)?; (r, rest.len()) };
        // `fold` keeps byte lengths, so the tail of the original path lines up.
        let rest = path[path.len() - rest_len..].to_string();
        for part in rest.split(['\\', '/']).filter(|p| !p.is_empty()) {
            if self.nodes[cur as usize].has(OPAQUE) { return None; }
            cur = match self.child(cur, &fold(part)) {
                Some(c) => c,
                None => {
                    let id = self.make(cur, &Item { name: part.to_string(), dir: true, ..Default::default() }, false);
                    self.nodes[id as usize].next = self.nodes[cur as usize].first;
                    self.nodes[cur as usize].first = id;
                    self.bump(cur, 0, 0, 1);
                    id
                }
            };
        }
        self.rev += 1;
        Some(cur)
    }

    /// Drops the listing below a folder and keeps only its measured totals.
    pub fn set_opaque(&mut self, id: u32, size: u64, files: u32, dirs: u32) {
        let mut c = self.nodes[id as usize].first;
        while c != NONE { let next = self.nodes[c as usize].next; self.release(c); c = next; }
        let was = self.nodes[id as usize];
        self.bump(was.parent, size as i64 - was.size as i64, files as i64 - was.files as i64, dirs as i64 - was.dirs as i64);
        let n = &mut self.nodes[id as usize];
        n.first = NONE; n.flags |= OPAQUE | NOISE; n.kind = 1;
        n.size = size; n.files = files; n.dirs = dirs;
        self.rev += 1;
    }

    /* ------------------------------- snapshot ------------------------------- */

    /// Writes a compact copy; loading it back takes a fraction of a second.
    pub fn save(&self, path: &Path, finished: u64) -> io::Result<()> {
        let tmp = path.with_extension("tmp");
        {
            let mut w = BufWriter::with_capacity(1 << 20, std::fs::File::create(&tmp)?);
            w.write_all(MAGIC)?;
            w.write_all(&finished.to_le_bytes())?;
            w.write_all(&(self.live as u32).to_le_bytes())?;
            let mut next_id = 0u32;
            for r in &self.roots {
                // Pre-order, children in listing order: parents always come first.
                let mut stack = vec![(*r, NONE)];
                while let Some((id, parent)) = stack.pop() {
                    let n = &self.nodes[id as usize];
                    let me = next_id;
                    next_id += 1;
                    let name = self.name(id).as_bytes();
                    w.write_all(&[n.flags & !LOWER, n.kind])?;
                    w.write_all(&n.name_len.to_le_bytes())?;
                    w.write_all(&parent.to_le_bytes())?;
                    w.write_all(&n.mtime.to_le_bytes())?;
                    if !n.is_dir() { w.write_all(&n.size.to_le_bytes())?; }
                    if n.has(OPAQUE) {
                        w.write_all(&n.size.to_le_bytes())?;
                        w.write_all(&n.files.to_le_bytes())?;
                        w.write_all(&n.dirs.to_le_bytes())?;
                    }
                    w.write_all(name)?;
                    let at = stack.len();
                    stack.extend(self.children(id).map(|c| (c, me)));
                    stack[at..].reverse();
                }
            }
            w.write_all(MAGIC)?;
            w.into_inner().map_err(|e| e.into_error())?.sync_all()?;
        }
        std::fs::rename(&tmp, path)
    }

    /// Returns the index and when its last full scan finished.
    pub fn load(path: &Path) -> io::Result<(Index, u64)> {
        let bad = |m: &str| io::Error::new(io::ErrorKind::InvalidData, m.to_string());
        let file = std::fs::File::open(path)?;
        let file_len = file.metadata()?.len();
        let mut r = BufReader::with_capacity(1 << 20, file);
        let mut m = [0u8; 8];
        r.read_exact(&mut m)?;
        if &m != MAGIC { return Err(bad("unknown format")); }
        let mut b8 = [0u8; 8];
        let mut b4 = [0u8; 4];
        r.read_exact(&mut b8)?;
        let finished = u64::from_le_bytes(b8);
        r.read_exact(&mut b4)?;
        let count = u32::from_le_bytes(b4) as usize;
        if count as u64 * 12 > file_len { return Err(bad("damaged")); }

        let mut ix = Index::default();
        ix.nodes.reserve_exact(count + count / 16);
        ix.names.reserve(count * 32);
        let mut last: Vec<u32> = vec![NONE; count];
        let mut buf = Vec::new();
        for i in 0..count {
            let mut h = [0u8; 12];
            r.read_exact(&mut h)?;
            let (flags, kind) = (h[0], h[1]);
            let len = u16::from_le_bytes([h[2], h[3]]);
            let parent = u32::from_le_bytes([h[4], h[5], h[6], h[7]]);
            let mtime = u32::from_le_bytes([h[8], h[9], h[10], h[11]]);
            if flags & FREE != 0 || (parent != NONE && parent as usize >= i) { return Err(bad("damaged")); }
            let (mut size, mut files, mut dirs) = (0, 0, 0);
            if flags & DIR == 0 || flags & OPAQUE != 0 { r.read_exact(&mut b8)?; size = u64::from_le_bytes(b8); }
            if flags & OPAQUE != 0 {
                r.read_exact(&mut b4)?; files = u32::from_le_bytes(b4);
                r.read_exact(&mut b4)?; dirs = u32::from_le_bytes(b4);
            }
            buf.resize(len as usize, 0);
            r.read_exact(&mut buf)?;
            let name = std::str::from_utf8(&buf).map_err(|_| bad("damaged"))?;
            let (name_off, name_len, lf) = ix.push_name(name);
            ix.nodes.push(Node { size, name_off, parent, next: NONE, first: NONE, mtime, files, dirs, name_len, flags: flags | lf, kind });
            if parent == NONE { ix.roots.push(i as u32); } else {
                let l = last[parent as usize];
                if l == NONE { ix.nodes[parent as usize].first = i as u32 } else { ix.nodes[l as usize].next = i as u32 }
                last[parent as usize] = i as u32;
            }
        }
        r.read_exact(&mut m)?;
        if &m != MAGIC { return Err(bad("truncated")); }
        for i in (0..count).rev() {
            let n = ix.nodes[i];
            if n.parent == NONE { continue; }
            let p = &mut ix.nodes[n.parent as usize];
            p.size += n.disk(); p.files += n.file_count(); p.dirs += n.dir_count();
        }
        ix.live = count;
        ix.rev = 1;
        Ok((ix, finished))
    }

    pub fn memory(&self) -> usize { self.nodes.capacity() * std::mem::size_of::<Node>() + self.names.capacity() }
}

const MAGIC: &[u8; 8] = b"RSXIDX04";

pub struct Children<'a> { ix: &'a Index, cur: u32 }
impl Iterator for Children<'_> {
    type Item = u32;
    fn next(&mut self) -> Option<u32> {
        if self.cur == NONE { return None; }
        let id = self.cur;
        self.cur = self.ix.nodes[id as usize].next;
        Some(id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn file(name: &str, size: u64) -> Item { Item { name: name.into(), size, mtime: 10, ..Default::default() } }
    fn dir(name: &str) -> Item { Item { name: name.into(), dir: true, mtime: 10, ..Default::default() } }

    /// Recomputes every folder total from scratch and compares.
    fn check(ix: &Index) {
        fn rec(ix: &Index, id: u32) -> (u64, u32, u32) {
            let n = &ix.nodes[id as usize];
            if !n.is_dir() { return (n.disk(), 1, 0); }
            if n.has(OPAQUE) { return (n.size, n.files, n.dirs + 1); }
            let (mut s, mut f, mut d) = (0, 0, 0);
            for c in ix.children(id) { let r = rec(ix, c); s += r.0; f += r.1; d += r.2; }
            assert_eq!((n.size, n.files, n.dirs), (s, f, d), "totals of {}", ix.path(id));
            (s, f, d + 1)
        }
        let mut seen = 0;
        for r in &ix.roots { let t = rec(ix, *r); seen += t.1 + t.2; }
        let opaque: u32 = ix.nodes.iter().filter(|n| n.has(OPAQUE) && !n.has(FREE)).map(|n| n.files + n.dirs).sum();
        assert_eq!((seen - opaque) as usize, ix.len());
    }

    fn sample() -> (Index, u32) {
        let mut ix = Index::default();
        let r = ix.add_root("C:\\");
        ix.sync(r, &[dir("Docs"), dir("Work"), file("Big.ISO", 1000)]);
        let docs = ix.find("c:\\docs").unwrap();
        ix.sync(docs, &[file("Été.TXT", 5), file("b.pdf", 7), dir("Sub")]);
        let sub = ix.find("C:\\Docs\\Sub").unwrap();
        ix.sync(sub, &[file("deep.mp4", 100)]);
        (ix, r)
    }

    #[test]
    fn totals_paths_and_case() {
        let (ix, r) = sample();
        check(&ix);
        assert_eq!(ix.nodes[r as usize].size, 1112);
        assert_eq!((ix.nodes[r as usize].files, ix.nodes[r as usize].dirs), (4, 3));
        let id = ix.find("c:\\DOCS\\été.txt").unwrap();
        assert_eq!(ix.path(id), format!("C:\\Docs{}Été.TXT", std::path::MAIN_SEPARATOR));
        assert_eq!(ix.ext(id), "txt");
        assert!(ix.find("C:\\Docs\\nope").is_none());
        assert!(ix.find("D:\\").is_none());
    }

    #[test]
    fn sync_adds_updates_and_removes() {
        let (mut ix, _) = sample();
        let docs = ix.find("C:\\Docs").unwrap();
        assert!(!ix.sync(docs, &[file("Été.TXT", 5), file("b.pdf", 7), dir("Sub")]).changed);
        let s = ix.sync(docs, &[file("a.png", 1), file("b.pdf", 70)]);
        assert!(s.changed);
        check(&ix);
        assert!(ix.find("C:\\Docs\\Sub\\deep.mp4").is_none());
        assert_eq!(ix.nodes[docs as usize].size, 71);
        ix.sync(docs, &[]);
        check(&ix);
        assert_eq!(ix.children(docs).count(), 0);
    }

    #[test]
    fn renamed_folder_keeps_its_contents() {
        let (mut ix, _) = sample();
        let docs = ix.find("C:\\Docs").unwrap();
        ix.sync(docs, &[file("Été.TXT", 5), file("b.pdf", 7), dir("Renamed")]);
        check(&ix);
        assert!(ix.find("C:\\Docs\\Renamed\\deep.mp4").is_some());
        ix.sync(docs, &[file("Été.TXT", 5), file("B.PDF", 7), dir("RENAMED")]);
        assert_eq!(ix.name(ix.find("C:\\Docs\\b.pdf").unwrap()), "B.PDF");
        assert!(ix.find("C:\\Docs\\renamed\\deep.mp4").is_some());
        check(&ix);
    }

    #[test]
    fn opaque_and_noise() {
        let (mut ix, r) = sample();
        ix.sync(r, &[dir("Docs"), dir("Work"), file("Big.ISO", 1000), dir("Program Files")]);
        let work = ix.find("C:\\Work").unwrap();
        ix.sync(work, &[dir("node_modules"), dir("cache"), file("x.js", 3)]);
        let nm = ix.find("C:\\Work\\node_modules").unwrap();
        assert!(ix.nodes[nm as usize].has(OPAQUE) && ix.nodes[nm as usize].kind == 0);
        assert!(!ix.nodes[ix.find("C:\\Work\\cache").unwrap() as usize].has(OPAQUE), "a user folder called cache is listed");
        assert!(ix.nodes[ix.find("C:\\Program Files").unwrap() as usize].has(NOISE));
        ix.set_opaque(nm, 500, 40, 6);
        ix.set_opaque(nm, 400, 30, 5);
        check(&ix);
        assert_eq!(ix.nodes[work as usize].size, 403);
        assert!(ix.covers("C:\\Work\\node_modules").is_none());
        // Turning a listed folder into a measured one releases what was below it.
        ix.set_opaque(ix.find("C:\\Docs").unwrap(), 9, 1, 0);
        check(&ix);
    }

    #[test]
    fn cloud_files_take_no_space() {
        let (mut ix, _) = sample();
        let w = ix.find("C:\\Work").unwrap();
        ix.sync(w, &[Item { flags: CLOUD, ..file("online.mov", 900) }]);
        assert_eq!(ix.nodes[w as usize].size, 0);
        ix.sync(w, &[file("online.mov", 900)]);
        assert_eq!(ix.nodes[w as usize].size, 900);
        check(&ix);
    }

    #[test]
    fn ensure_then_full_listing() {
        let mut ix = Index::default();
        let r = ix.add_root("C:\\");
        let me = ix.ensure("C:\\Users\\Me").unwrap();
        ix.sync(me, &[file("a", 1)]);
        ix.sync(r, &[file("z", 2), dir("Users"), dir("Other")]);
        check(&ix);
        assert_eq!(ix.find("C:\\users\\me\\a").map(|i| ix.nodes[i as usize].size), Some(1));
    }

    #[test]
    fn snapshot_round_trip_and_damage() {
        let (mut ix, r) = sample();
        let work = ix.find("C:\\Work").unwrap();
        ix.sync(work, &[dir("node_modules")]);
        ix.set_opaque(ix.find("C:\\Work\\node_modules").unwrap(), 500, 40, 6);
        ix.sync(ix.find("C:\\Docs\\Sub").unwrap(), &[file("one", 1), file("two", 2)]);
        let p = std::env::temp_dir().join(format!("rsx-test-{}.idx", std::process::id()));
        ix.save(&p, 42).unwrap();
        let (b, at) = Index::load(&p).unwrap();
        assert_eq!(at, 42);
        check(&b);
        assert_eq!(b.len(), ix.len());
        let (x, y) = (&ix.nodes[r as usize], &b.nodes[b.roots[0] as usize]);
        assert_eq!((x.size, x.files, x.dirs), (y.size, y.files, y.dirs));
        let paths = |i: &Index| { let mut v = vec![]; i.walk(i.roots[0], |id, _| v.push(i.path(id))); v.sort(); v };
        assert_eq!(paths(&ix), paths(&b));
        let bytes = std::fs::read(&p).unwrap();
        std::fs::write(&p, &bytes[..bytes.len() - 5]).unwrap();
        assert!(Index::load(&p).is_err());
        let _ = std::fs::remove_file(&p);
    }
}
