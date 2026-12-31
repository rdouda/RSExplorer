//! Whole-PC search: query language, ranking and the search endpoints.

use crate::common::*;
use crate::fsindex::*;
use axum::{
    extract::{Query, State},
    response::Json,
};
use memchr::memmem::Finder;
use rusqlite::{params, Connection};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{cmp::Ordering, collections::HashMap, path::Path};

/* ----------------------------------- the query ---------------------------------- */

#[derive(Clone, Copy, PartialEq, Debug)]
enum Place {
    /// In the name, or in a folder above it as long as another word is in the name.
    Any,
    /// Only in the name.
    Name,
    /// Only in a folder above.
    Above,
}

struct Term { text: Vec<u8>, find: Finder<'static>, place: Place, not: bool }

#[derive(Default)]
pub struct Parsed {
    terms: Vec<Term>,
    pub exts: Vec<String>,
    kinds: Vec<u8>,
    min: Option<u64>,
    max: Option<u64>,
    after: Option<u64>,
    before: Option<u64>,
    dirs: Option<bool>,
}

impl Parsed {
    fn is_empty(&self) -> bool {
        self.terms.is_empty() && self.exts.is_empty() && self.kinds.is_empty() && self.min.is_none() && self.max.is_none()
            && self.after.is_none() && self.before.is_none() && self.dirs.is_none()
    }
    fn term(&mut self, text: &str, place: Place, not: bool) {
        let t = fold(text).into_bytes();
        if t.is_empty() || self.terms.len() >= 12 { return; }
        self.terms.push(Term { find: Finder::new(&t).into_owned(), text: t, place, not });
    }
}

fn parse_size(s: &str) -> Option<u64> {
    let s = s.to_ascii_lowercase();
    let at = s.find(|c: char| !(c.is_ascii_digit() || c == '.')).unwrap_or(s.len());
    let n: f64 = s[..at].parse().ok()?;
    let mult = match s[at..].trim_end_matches('b') { "" => 1u64, "k" => 1 << 10, "m" => 1 << 20, "g" => 1 << 30, "t" => 1 << 40, _ => return None };
    Some((n * mult as f64) as u64)
}

fn parse_age(s: &str) -> Option<u64> {
    const DAY: u64 = 86_400;
    Some(match s {
        "today" => DAY, "yesterday" => 2 * DAY, "week" | "thisweek" => 7 * DAY, "month" | "thismonth" => 30 * DAY, "year" | "thisyear" => 365 * DAY,
        _ => {
            let at = s.find(|c: char| !c.is_ascii_digit())?;
            s[..at].parse::<u64>().ok()?.checked_mul(match &s[at..] { "h" => 3600, "d" => DAY, "w" => 7 * DAY, "m" | "mo" => 30 * DAY, "y" => 365 * DAY, _ => return None })?
        }
    })
}

fn kind_named(s: &str) -> Option<Vec<u8>> {
    let k = |n: &str| KINDS.iter().position(|k| *k == n).map(|i| i as u8);
    Some(match s {
        "image" | "images" | "photo" | "photos" | "picture" | "pictures" | "pic" => vec![k("image")?],
        "video" | "videos" | "movie" | "movies" => vec![k("video")?],
        "audio" | "music" | "song" | "songs" => vec![k("audio")?],
        "doc" | "docs" | "document" | "documents" => vec![k("doc")?, k("pdf")?, k("sheet")?, k("slide")?, k("text")?, k("ebook")?],
        "app" | "apps" | "program" => vec![k("exe")?],
        "zip" | "archives" => vec![k("archive")?],
        other => vec![k(other)?],
    })
}

/// `invoice .pdf size:>1mb modified:week -draft "final copy" in:work type:image`
pub fn parse(q: &str, now: u64) -> Parsed {
    let mut p = Parsed::default();
    let (mut words, mut cur, mut quoted, mut was_quoted) = (Vec::<(String, bool)>::new(), String::new(), false, false);
    for c in q.chars() {
        match c {
            '"' => { quoted = !quoted; was_quoted = true; }
            c if c.is_whitespace() && !quoted => { if !cur.is_empty() { words.push((std::mem::take(&mut cur), was_quoted)); } was_quoted = false; }
            c => cur.push(c),
        }
    }
    if !cur.is_empty() { words.push((cur, was_quoted)); }

    for (w, quoted) in words {
        let (not, body) = match w.strip_prefix('-') { Some(r) if !r.is_empty() => (true, r), _ => (false, w.as_str()) };
        let low = body.to_lowercase();
        if !quoted || low.starts_with("in:") {
            if let Some((key, val)) = low.split_once(':').filter(|(k, v)| k.len() > 1 && !v.is_empty()) {
                let known = match key {
                    "ext" => { p.exts.extend(val.split(',').map(|e| e.trim_start_matches('.').to_string())); true }
                    "type" | "kind" | "is" => match val {
                        "folder" | "folders" | "dir" => { p.dirs = Some(true); true }
                        "file" | "files" => { p.dirs = Some(false); true }
                        v => kind_named(v).map(|k| p.kinds.extend(k)).is_some(),
                    },
                    "size" => {
                        let (op, v) = if let Some(v) = val.strip_prefix('>') { ('>', v) } else if let Some(v) = val.strip_prefix('<') { ('<', v) } else { ('>', val) };
                        match parse_size(v.trim_start_matches('=')) { Some(n) => { if op == '>' { p.min = Some(n) } else { p.max = Some(n) } true } None => false }
                    }
                    "modified" | "date" | "changed" => {
                        let (older, v) = match val.strip_prefix('>') { Some(v) => (true, v), None => (false, val.strip_prefix('<').unwrap_or(val)) };
                        match parse_age(v) { Some(a) => { let t = now.saturating_sub(a); if older { p.before = Some(t) } else { p.after = Some(t) } true } None => false }
                    }
                    "in" | "path" => { for part in val.split(['\\', '/']) { p.term(part, Place::Above, not); } true }
                    _ => false,
                };
                if known { continue; }
            }
            // `.pdf` on its own means the extension.
            if let Some(e) = low.strip_prefix('.').or_else(|| low.strip_prefix("*.")) {
                if !not && (1..=6).contains(&e.len()) && e.chars().all(|c| c.is_ascii_alphanumeric()) && kind_of_ext(e) != K_OTHER { p.exts.push(e.to_string()); continue; }
            }
        }
        if body.contains(['\\', '/']) {
            let parts: Vec<&str> = body.split(['\\', '/']).filter(|x| !x.is_empty()).collect();
            for (i, part) in parts.iter().enumerate() { p.term(part, if i + 1 == parts.len() { Place::Name } else { Place::Above }, not); }
        } else {
            for part in body.split('*') { p.term(part, if quoted { Place::Name } else { Place::Any }, not); }
        }
    }
    p
}

/* ------------------------------------ ranking ----------------------------------- */

fn quality(name: &[u8], at: usize, len: usize) -> i32 {
    let end = at + len;
    let ends_word = end == name.len() || !name[end].is_ascii_alphanumeric();
    if at == 0 {
        let rest_is_ext = end == name.len() || (name[end] == b'.' && !name[end + 1..].contains(&b'.'));
        return if rest_is_ext { 100 } else if ends_word { 80 } else { 70 };
    }
    if !name[at - 1].is_ascii_alphanumeric() && name[at - 1] < 128 { return if ends_word { 58 } else { 46 }; }
    20
}

fn score(ix: &Index, id: u32, n: &Node, p: &Parsed, now: u64) -> Option<i32> {
    if n.has(FREE) || n.parent == NONE { return None; }
    let dir = n.is_dir();
    if p.dirs.is_some_and(|d| d != dir) { return None; }
    if (!p.kinds.is_empty() && (dir || !p.kinds.contains(&n.kind))) || (dir && !p.exts.is_empty()) { return None; }
    // Sizes mean files, unless folders were asked for.
    if p.min.is_some_and(|m| n.size < m || (dir && p.dirs != Some(true))) || p.max.is_some_and(|m| n.size > m || dir) { return None; }
    if p.after.is_some_and(|t| (n.mtime as u64) < t) || p.before.is_some_and(|t| n.mtime as u64 >= t) { return None; }

    let name = ix.lower(n);
    let (mut sum, mut in_name, mut missing, mut words) = (0, 0, 0u32, 0);
    for (i, t) in p.terms.iter().enumerate() {
        let hit = if t.place == Place::Above { None } else { t.find.find(name) };
        if t.not {
            if hit.is_some() { return None; }
            if t.place == Place::Above { missing |= 1 << i; }
            continue;
        }
        words += 1;
        match hit {
            Some(at) => { in_name += 1; sum += quality(name, at, t.text.len()); }
            None if t.place == Place::Name => return None,
            None => missing |= 1 << i,
        }
    }
    let wants_name = p.terms.iter().any(|t| !t.not && t.place != Place::Above);
    if wants_name && in_name == 0 { return None; }
    if !p.exts.is_empty() {
        let e = ix.ext(id);
        if !p.exts.iter().any(|x| x == e) { return None; }
    }
    if missing != 0 {
        let mut cur = n.parent;
        while cur != NONE && missing != 0 {
            let a = &ix.nodes[cur as usize];
            let an = ix.lower(a);
            for (i, t) in p.terms.iter().enumerate() {
                if missing & (1 << i) != 0 && t.find.find(an).is_some() {
                    if t.not { return None; }
                    missing &= !(1 << i);
                    sum += 14;
                }
            }
            cur = a.parent;
        }
        if p.terms.iter().enumerate().any(|(i, t)| missing & (1 << i) != 0 && !t.not) { return None; }
    }

    let mut s = if words > 0 { sum / words } else { 40 };
    if words > 0 { s -= (name.len() / 5).min(12) as i32; }
    if n.has(NOISE) { s -= 48; }
    if n.has(HIDDEN) { s -= 14; }
    if dir { s += 7; }
    s += match now.saturating_sub(n.mtime as u64) / 86_400 { 0..=2 => 14, 3..=14 => 10, 15..=60 => 6, 61..=365 => 3, _ => 0 };
    Some(s)
}

#[derive(Clone, Copy, PartialEq)]
pub enum Sort { Relevance, Name, Size, Time, Ext, Path }

pub struct Found { pub ids: Vec<u32>, pub total: usize, pub size: u64 }

pub fn run(ix: &Index, p: &Parsed, scope: Option<u32>, sort: Sort, asc: bool, limit: usize, now: u64, extra: &HashMap<u32, i32>) -> Found {
    let mut hits: Vec<(i32, u32)> = Vec::new();
    let boost = |id: u32, s: i32| s + extra.get(&id).copied().unwrap_or(0);
    if let Some(root) = scope {
        ix.walk(root, |id, n| if let Some(s) = score(ix, id, n, p, now) { hits.push((boost(id, s), id)); });
    } else {
        let threads = std::thread::available_parallelism().map_or(2, |n| n.get() / 2).clamp(1, 8);
        let chunk = (ix.nodes.len() / threads + 1).max(20_000);
        std::thread::scope(|sc| {
            let jobs: Vec<_> = ix.nodes.chunks(chunk).enumerate().map(|(c, nodes)| sc.spawn(move || {
                let base = (c * chunk) as u32;
                nodes.iter().enumerate().filter_map(|(i, n)| { let id = base + i as u32; score(ix, id, n, p, now).map(|s| (s, id)) }).collect::<Vec<_>>()
            })).collect();
            for j in jobs { if let Ok(v) = j.join() { hits.extend(v.into_iter().map(|(s, id)| (boost(id, s), id))); } }
        });
    }
    let total = hits.len();
    let size = hits.iter().map(|(_, id)| &ix.nodes[*id as usize]).filter(|n| !n.is_dir()).map(|n| n.disk()).sum();

    let node = |id: u32| &ix.nodes[id as usize];
    let by_name = |a: u32, b: u32| ix.lower(node(a)).cmp(ix.lower(node(b)));
    let cmp = |a: &(i32, u32), b: &(i32, u32)| -> Ordering {
        let o = match sort {
            Sort::Relevance => return b.0.cmp(&a.0).then_with(|| node(b.1).mtime.cmp(&node(a.1).mtime)).then(a.1.cmp(&b.1)),
            Sort::Name => by_name(a.1, b.1),
            Sort::Size => node(a.1).size.cmp(&node(b.1).size),
            Sort::Time => node(a.1).mtime.cmp(&node(b.1).mtime),
            Sort::Ext => ix.ext(a.1).cmp(ix.ext(b.1)),
            Sort::Path => ix.path(a.1).cmp(&ix.path(b.1)),
        };
        (if asc { o } else { o.reverse() }).then_with(|| by_name(a.1, b.1)).then(a.1.cmp(&b.1))
    };
    if hits.len() > limit && limit > 0 { hits.select_nth_unstable_by(limit, cmp); hits.truncate(limit); }
    hits.sort_unstable_by(cmp);
    Found { ids: hits.into_iter().map(|(_, id)| id).collect(), total, size }
}

/* ------------------------------------ results ----------------------------------- */

pub type Labels = HashMap<String, (Option<String>, bool)>;

pub fn labels(conn: &Connection) -> Labels {
    let Ok(mut s) = conn.prepare("SELECT path_lower, color, star FROM labels") else { return Labels::new() };
    let rows = s.query_map([], |r| Ok((r.get::<_, String>(0)?, (r.get(1)?, r.get::<_, i64>(2)? != 0))));
    rows.map(|r| r.flatten().collect()).unwrap_or_default()
}

pub fn entry(ix: &Index, id: u32, labels: &Labels) -> Entry {
    let n = &ix.nodes[id as usize];
    let path = ix.path(id);
    let (label, star) = if labels.is_empty() { (None, false) } else { labels.get(&key_of(&path)).cloned().unwrap_or_default() };
    Entry {
        name: ix.name(id).to_string(), path, is_dir: n.is_dir(), size: if n.is_dir() { 0 } else { n.size },
        dir_size: n.is_dir().then_some(n.size), mtime: n.mtime as u64, ext: ix.ext(id).to_string(), hidden: n.has(HIDDEN), link: n.has(LINK),
        label, star, ..Default::default()
    }
}

/// Files a person would call new: things one opens, at most two per folder, nothing that a
/// running game or a build writes every minute.
pub fn news(ix: &Index, want: usize, now: u64) -> Vec<u32> {
    let mut all: Vec<(u32, u32)> = ix.nodes.iter().enumerate().filter(|(_, n)| {
        n.flags & (FREE | DIR | NOISE | LINK | HIDDEN) == 0 && matches!(n.kind, 0..=6 | 8 | 10 | 13) && n.size > 0 && n.mtime as u64 <= now + 86_400 && n.mtime as u64 + 60 * 86_400 > now
    }).map(|(i, n)| (n.mtime, i as u32)).collect();
    all.sort_unstable_by(|a, b| b.cmp(a));
    let mut per: HashMap<u32, u32> = HashMap::new();
    all.into_iter().map(|x| x.1).filter(|id| {
        let ext = ix.ext(*id);
        let stem = ix.name(*id).split('.').next().unwrap_or("");
        let machine = stem.len() >= 16 && stem.chars().all(|c| c.is_ascii_hexdigit() || c == '-' || c == '_');
        !matches!(ext, "log" | "ico" | "svg" | "gz") && !machine && { let n = per.entry(ix.nodes[*id as usize].parent).or_default(); *n += 1; *n <= 2 }
    }).take(want).collect()
}

/* ------------------------------ files the user opens ---------------------------- */

pub fn note_open(conn: &Connection, path: &str) {
    // Unpacked only to be looked at; gone at the next start.
    if path.contains(crate::archive::OPENED) { return; }
    let _ = conn.execute(
        "INSERT INTO opens (path_lower, path, count, last) VALUES (?1, ?2, 1, ?3) ON CONFLICT(path_lower) DO UPDATE SET path = excluded.path, count = count + 1, last = excluded.last",
        params![key_of(path), path, now_secs() as i64],
    );
}

fn opens(conn: &Connection, limit: u32) -> Vec<(String, i64, i64)> {
    let Ok(mut s) = conn.prepare("SELECT path, count, last FROM opens ORDER BY last DESC LIMIT ?1") else { return vec![] };
    let rows = s.query_map(params![limit], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)));
    rows.map(|r| r.flatten().collect()).unwrap_or_default()
}

/// Files opened often or lately come first when their name matches.
fn boosts(ix: &Index, conn: &Connection, p: &Parsed, now: u64) -> HashMap<u32, i32> {
    opens(conn, 400).into_iter().filter_map(|(path, count, last)| {
        let name = fold(&file_name_of(&path));
        if !p.terms.iter().any(|t| !t.not && t.find.find(name.as_bytes()).is_some()) { return None; }
        let days = now.saturating_sub(last as u64) / 86_400;
        Some((ix.find(&path)?, (count.min(10) * 2) as i32 + if days < 7 { 22 } else if days < 45 { 12 } else { 4 }))
    }).collect()
}

/* ----------------------------------- endpoints ---------------------------------- */

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct SearchQuery {
    q: String,
    ext: Option<String>,
    kind: Option<String>,
    min_size: Option<u64>,
    max_size: Option<u64>,
    days: Option<u64>,
    scope: Option<String>,
    sort: Option<String>,
    dir: Option<String>,
    limit: Option<usize>,
    label: Option<String>,
    star: Option<u8>,
}

pub async fn search(State(st): State<St>, Query(q): Query<SearchQuery>) -> ApiResult<Json<Value>> {
    let idx = st.idx.clone();
    db(&st, move |conn| {
        let started = std::time::Instant::now();
        let now = now_secs();
        let mut p = parse(&q.q, now);
        if let Some(e) = &q.ext { p.exts.extend(e.split(',').map(|s| s.trim().trim_start_matches('.').to_lowercase()).filter(|s| !s.is_empty())); }
        match q.kind.as_deref() { Some("file") => p.dirs = Some(false), Some("dir") => p.dirs = Some(true), _ => {} }
        if q.min_size.is_some() { p.min = q.min_size; }
        if q.max_size.is_some() { p.max = q.max_size; }
        if let Some(d) = q.days.filter(|d| *d > 0) { p.after = Some(now.saturating_sub(d * 86_400)); }
        let asc = q.dir.as_deref() == Some("asc");
        let sort = match q.sort.as_deref() {
            Some("name") => Sort::Name, Some("size") => Sort::Size, Some("mtime") => Sort::Time, Some("ext") => Sort::Ext, Some("path") => Sort::Path,
            _ => Sort::Relevance,
        };
        let limit = q.limit.unwrap_or(1000).clamp(1, 5000);
        let marks = labels(conn);
        let ix = idx.read();

        let scope = match q.scope.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            None => None,
            Some(s) => {
                let s = display_path(&norm_path(s));
                match ix.covers(&s) {
                    Some(id) => Some(id),
                    // Not indexed (USB stick, Windows folder…): look at the disk instead.
                    None => {
                        drop(ix);
                        let (tmp, complete) = crate::indexer::scan_once(&s, std::time::Duration::from_secs(8));
                        let f = run(&tmp, &p, Some(tmp.roots[0]), sort, asc, limit, now, &HashMap::new());
                        let entries: Vec<Entry> = f.ids.iter().map(|id| entry(&tmp, *id, &marks)).collect();
                        return Ok(Json(json!({ "entries": entries, "total": f.total, "totalSize": f.size, "tookMs": started.elapsed().as_millis() as u64, "live": true, "partial": !complete })));
                    }
                }
            }
        };

        // Labels and stars are few: start from them instead of from every file.
        if q.star == Some(1) || q.label.as_deref().is_some_and(|l| !l.is_empty()) {
            let mut list: Vec<Entry> = marks.iter().filter(|(_, (c, s))| {
                (q.star != Some(1) || *s) && match q.label.as_deref() { None | Some("") => true, Some("any") => c.is_some(), Some(l) => c.as_deref() == Some(l) }
            }).filter_map(|(path, _)| {
                if let Some(id) = ix.find(path) {
                    if scope.is_some_and(|s| !ix.is_below(id, s)) { return None; }
                    return (p.is_empty() || score(&ix, id, &ix.nodes[id as usize], &p, now).is_some()).then(|| entry(&ix, id, &marks));
                }
                let pb = Path::new(path);
                let md = std::fs::metadata(pb).ok()?;
                let mut e = entry_from_md(pb, file_name_of(path), &md, false);
                (e.label, e.star) = marks.get(path).cloned().unwrap_or_default();
                Some(e)
            }).collect();
            list.sort_by_key(|e| std::cmp::Reverse(e.mtime));
            let total = list.len();
            let size: u64 = list.iter().map(|e| e.size).sum();
            return Ok(Json(json!({ "entries": list, "total": total, "totalSize": size, "tookMs": started.elapsed().as_millis() as u64 })));
        }

        let extra = if p.terms.is_empty() { HashMap::new() } else { boosts(&ix, conn, &p, now) };
        let f = run(&ix, &p, scope, sort, asc, limit, now, &extra);
        let entries: Vec<Entry> = f.ids.iter().map(|id| entry(&ix, *id, &marks)).collect();
        Ok(Json(json!({ "entries": entries, "total": f.total, "totalSize": f.size, "tookMs": started.elapsed().as_millis() as u64 })))
    })
    .await
}

/// For the start page: files opened from the app, and files that are new on the PC.
pub async fn recent(State(st): State<St>) -> ApiResult<Json<Value>> {
    let idx = st.idx.clone();
    db(&st, move |conn| {
        let marks = labels(conn);
        let list: Vec<Entry> = opens(conn, 60).into_iter().filter_map(|(path, _, last)| {
            let pb = Path::new(&path);
            let md = std::fs::metadata(pb).ok()?;
            if md.is_dir() { return None; }
            let mut e = entry_from_md(pb, file_name_of(&path), &md, false);
            (e.label, e.star) = marks.get(&key_of(&path)).cloned().unwrap_or_default();
            e.opened = Some(last as u64);
            Some(e)
        }).take(24).collect();
        let ix = idx.read();
        let new: Vec<Entry> = news(&ix, 8, now_secs()).into_iter().map(|i| entry(&ix, i, &marks)).collect();
        Ok(Json(json!({ "entries": list, "new": new })))
    })
    .await
}

#[derive(Deserialize)]
pub struct OpenedReq { path: String }
pub async fn opened(State(st): State<St>, Json(r): Json<OpenedReq>) -> ApiResult<Json<Value>> {
    db(&st, move |c| { note_open(c, &display_path(&norm_path(&r.path))); Ok(Json(json!({ "ok": true }))) }).await
}

/// Start menu shortcuts, so the search box can launch programs too.
pub async fn apps() -> ApiResult<Json<Value>> {
    blocking(|| {
        let mut out: Vec<Value> = Vec::new();
        let mut seen = std::collections::HashSet::new();
        for base in ["APPDATA", "ProgramData"].iter().filter_map(std::env::var_os) {
            let dir = Path::new(&base).join("Microsoft\\Windows\\Start Menu\\Programs");
            for e in walkdir::WalkDir::new(dir).max_depth(4).into_iter().flatten() {
                let p = e.path();
                let ext = ext_of(&p.to_string_lossy());
                if ext != "lnk" && ext != "appref-ms" { continue; }
                let name = p.file_stem().unwrap_or_default().to_string_lossy().to_string();
                let low = name.to_lowercase();
                if low.contains("uninstall") || low.contains("readme") || !seen.insert(low) { continue; }
                out.push(json!({ "name": name, "path": display_path(p) }));
            }
        }
        Ok(Json(json!({ "apps": out })))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    const NOW: u64 = 1_800_000_000;

    fn f(name: &str, size: u64, age_days: u64) -> Item { Item { name: name.into(), size, mtime: (NOW - age_days * 86_400) as u32, ..Default::default() } }
    fn d(name: &str) -> Item { Item { name: name.into(), dir: true, mtime: 1, ..Default::default() } }

    fn world() -> Index {
        let mut ix = Index::default();
        let r = ix.add_root("C:\\");
        ix.sync(r, &[d("Users"), d("Program Files")]);
        let add = |ix: &mut Index, p: &str, items: &[Item]| { let id = ix.ensure(p).unwrap(); ix.sync(id, items); };
        add(&mut ix, "C:\\Program Files\\Report Tool", &[f("report.dll", 10, 400), f("report.exe", 10, 400)]);
        add(&mut ix, "C:\\Users\\me\\Documents\\Work 2026", &[f("Report.pdf", 5 << 20, 1), f("Annual report draft.docx", 9000, 30), f("prereports.txt", 5, 500), f("notes.txt", 5, 3)]);
        add(&mut ix, "C:\\Users\\me\\Videos", &[f("Holiday.mp4", 2 << 30, 200), f("report clip.mkv", 1 << 20, 900)]);
        ix
    }
    fn names(ix: &Index, q: &str) -> Vec<String> {
        run(ix, &parse(q, NOW), None, Sort::Relevance, false, 50, NOW, &HashMap::new()).ids.iter().map(|i| ix.name(*i).to_string()).collect()
    }

    #[test]
    fn best_match_first_and_app_files_last() {
        let n = names(&world(), "report");
        assert_eq!(n[0], "Report.pdf");
        // The user's own files beat a program's, even when the program matches the word exactly.
        let at = |x: &str| n.iter().position(|y| y == x).unwrap();
        assert!(at("Annual report draft.docx") < at("report.exe") && at("report clip.mkv") < at("report.dll"), "{n:?}");
        assert_eq!(n.len(), 7);
    }

    #[test]
    fn words_may_match_the_folder() {
        let ix = world();
        assert_eq!(names(&ix, "work notes"), ["notes.txt"]);
        assert_eq!(names(&ix, "in:videos report"), ["report clip.mkv"]);
        assert_eq!(names(&ix, "documents\\work\\report")[0], "Report.pdf");
        assert_eq!(names(&ix, "-in:users report").len(), 3);
        assert!(names(&ix, "report nowhere").is_empty());
    }

    #[test]
    fn filters() {
        let ix = world();
        assert_eq!(names(&ix, "type:video size:>1gb"), ["Holiday.mp4"]);
        assert_eq!(names(&ix, ".pdf"), ["Report.pdf"]);
        assert_eq!(names(&ix, "report modified:7d"), ["Report.pdf"]);
        assert_eq!(names(&ix, "report type:doc -draft").len(), 2);
        assert_eq!(names(&ix, "\"report draft\""), ["Annual report draft.docx"]);
        assert_eq!(names(&ix, "type:folder report"), ["Report Tool"]);
        assert_eq!(names(&ix, "holi*mp4"), ["Holiday.mp4"]);
        assert_eq!(names(&ix, "ext:exe,dll").len(), 2);
        // Filters alone: the user's files first, newest first.
        assert_eq!(names(&ix, "type:file")[0], "Report.pdf");
        assert!(names(&ix, "type:file")[6].starts_with("report."));
    }

    #[test]
    fn odd_input_does_not_break() {
        let ix = world();
        for q in ["", " ", "-", "\"", "size:", "size:>zz", "type:nope", ":", "*", "\\", "ext:", "a:b:c", "modified:99999999999999999999d", "été İ"] { names(&ix, q); }
        assert_eq!(parse_size("1.5gb"), Some(1610612736));
        assert_eq!(parse_size("10"), Some(10));
    }

    #[test]
    fn sorting_scope_and_limits() {
        let ix = world();
        let me = ix.find("C:\\Users\\me").unwrap();
        let r = run(&ix, &parse("type:file", NOW), Some(me), Sort::Size, false, 2, NOW, &HashMap::new());
        assert_eq!((r.total, r.ids.len(), ix.name(r.ids[0])), (6, 2, "Holiday.mp4"));
        let r = run(&ix, &parse("type:file", NOW), Some(me), Sort::Name, true, 9, NOW, &HashMap::new());
        assert_eq!(ix.name(r.ids[0]), "Annual report draft.docx");
    }
}
