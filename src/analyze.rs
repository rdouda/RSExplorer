//! Disk analysis: folder sizes, space usage, the overview, duplicates and content search.

use crate::common::*;
use crate::fsindex::*;
use crate::indexer::scan_once;
use crate::search::{entry, labels};
use crate::sys;
use axum::{
    extract::{Query, State},
    response::Json,
};
use rusqlite::{params, Connection};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{BinaryHeap, HashMap, HashSet},
    fs,
    io::{Read, Seek, SeekFrom},
    path::Path,
    sync::atomic::Ordering,
    time::{Duration, Instant},
};
use walkdir::WalkDir;

const DAY: u64 = 86_400;

#[derive(Deserialize)]
pub struct PathQ { path: String }

/// Answers from the index when it can, and from a quick look at the disk when it cannot.
fn with_index<T>(st: &St, path: &str, limit: Duration, f: impl FnOnce(&Index, u32, bool, bool) -> T) -> T {
    let ix = st.idx.read();
    if let Some(id) = ix.covers(path) { return f(&ix, id, true, st.idx.finished_at.load(Ordering::Relaxed) == 0); }
    // `node_modules` and friends are measured as a whole.
    drop(ix);
    let (tmp, complete) = scan_once(path, limit);
    f(&tmp, tmp.roots[0], false, !complete)
}

pub async fn dir_size(State(st): State<St>, Query(q): Query<PathQ>) -> ApiResult<Json<Value>> {
    let p = display_path(&norm_path(&q.path));
    blocking(move || {
        let answer = |n: &Node, src: &str, partial: bool| Json(json!({ "size": n.size, "files": n.files, "folders": n.dirs, "source": src, "partial": partial }));
        {
            let ix = st.idx.read();
            if let Some(n) = ix.find(&p).map(|id| ix.nodes[id as usize]).filter(|n| n.is_dir() && (!n.has(OPAQUE) || n.kind == 1)) {
                return Ok(answer(&n, "index", st.idx.finished_at.load(Ordering::Relaxed) == 0));
            }
        }
        let (tmp, complete) = scan_once(&p, Duration::from_secs(12));
        Ok(answer(&tmp.nodes[tmp.roots[0] as usize], "disk", !complete))
    })
    .await
}

// ---------------------------------------------------------------------------
// Storage map
// ---------------------------------------------------------------------------

#[derive(Default)]
struct Breakdown { kinds: [(u64, u32); 16], packed: (u64, u32), ages: [(u64, u32); 4], top: BinaryHeap<std::cmp::Reverse<(u64, u32)>> }

/// Unknown files inside app folders are program data, not a mystery.
fn kind_in_charts(n: &Node) -> u8 { if n.kind >= K_OTHER && n.has(NOISE) { K_GAME } else { n.kind.min(K_OTHER) } }

impl Breakdown {
    /// Everything below `id`, by kind and by age, plus the largest files.
    fn of(ix: &Index, id: u32, top: usize, now: u64) -> Self {
        let mut b = Breakdown::default();
        ix.walk(id, |i, n| {
            if n.has(OPAQUE) { b.packed.0 += n.size; b.packed.1 += n.files; return; }
            if n.is_dir() { return; }
            let size = n.disk();
            let k = &mut b.kinds[kind_in_charts(n) as usize];
            k.0 += size; k.1 += 1;
            let a = &mut b.ages[match now.saturating_sub(n.mtime as u64) / DAY { 0..=30 => 0, 31..=182 => 1, 183..=730 => 2, _ => 3 }];
            a.0 += size; a.1 += 1;
            if b.top.len() < top || b.top.peek().is_some_and(|t| t.0 .0 < size) {
                b.top.push(std::cmp::Reverse((size, i)));
                if b.top.len() > top { b.top.pop(); }
            }
        });
        b
    }
    fn kinds_json(&self) -> Vec<Value> {
        let mut v: Vec<(&str, u64, u32)> = KINDS.iter().zip(self.kinds).filter(|(_, k)| k.1 > 0).map(|(n, k)| (*n, k.0, k.1)).collect();
        if self.packed.1 > 0 { v.push(("packed", self.packed.0, self.packed.1)); }
        v.sort_by_key(|k| std::cmp::Reverse(k.1));
        v.into_iter().map(|(k, size, count)| json!({ "k": k, "size": size, "count": count })).collect()
    }
    fn ages_json(&self) -> Vec<Value> {
        ["Past month", "1 to 6 months ago", "6 months to 2 years", "Over 2 years ago"].iter().zip(self.ages).map(|(l, (s, c))| json!({ "label": l, "size": s, "count": c })).collect()
    }
}

fn by_size(ix: &Index, id: u32) -> Vec<u32> {
    let mut v: Vec<u32> = ix.children(id).collect();
    v.sort_by_key(|c| std::cmp::Reverse(ix.nodes[*c as usize].disk()));
    v
}

/// The kinds a chart can tell apart, by index into `KINDS`. Same names as `GROUPS` in icons.js.
const GROUP_OF: [&str; 16] = ["image", "video", "audio", "doc", "doc", "doc", "doc", "code", "doc", "code", "archive", "app", "code", "doc", "app", "other"];

/// What most of the space in a file or folder is used for.
fn main_group(ix: &Index, id: u32) -> &'static str {
    let n = &ix.nodes[id as usize];
    if n.has(OPAQUE) { return "packed"; }
    if !n.is_dir() { return GROUP_OF[kind_in_charts(n) as usize]; }
    let mut sum: HashMap<&str, u64> = HashMap::new();
    let mut kinds = [0u64; 17];
    ix.walk(id, |_, n| if n.has(OPAQUE) { kinds[16] += n.size } else if !n.is_dir() { kinds[kind_in_charts(n) as usize] += n.disk() });
    for (i, s) in kinds.iter().enumerate() { *sum.entry(if i == 16 { "packed" } else { GROUP_OF[i] }).or_default() += s; }
    sum.into_iter().max_by_key(|(k, s)| (*s, *k)).map_or("other", |x| x.0)
}

fn usage_item(ix: &Index, id: u32) -> Value {
    let n = &ix.nodes[id as usize];
    json!({
        "name": ix.name(id), "path": ix.path(id), "isDir": n.is_dir(), "size": n.disk(), "files": n.files, "folders": n.dirs,
        "ext": ix.ext(id), "mtime": n.mtime, "group": main_group(ix, id),
    })
}

/// What is taking the space inside a folder: children, two levels deep, plus breakdowns.
pub async fn usage(State(st): State<St>, Query(q): Query<PathQ>) -> ApiResult<Json<Value>> {
    let p = display_path(&norm_path(&q.path));
    if !Path::new(&p).is_dir() { return Err(ApiError::not_found("This folder no longer exists")); }
    db(&st.clone(), move |conn| {
        let marks = labels(conn);
        let now = now_secs();
        Ok(Json(with_index(&st, &p, Duration::from_secs(10), |ix, id, indexed, partial| {
            let total = ix.nodes[id as usize].size;
            let kids = by_size(ix, id);
            let items: Vec<Value> = kids.iter().take(300).map(|c| {
                let mut v = usage_item(ix, *c);
                let n = &ix.nodes[*c as usize];
                if n.is_dir() && n.size > total / 60 {
                    v["children"] = by_size(ix, *c).into_iter().take(14).filter(|g| ix.nodes[*g as usize].disk() > n.size / 200).map(|g| usage_item(ix, g)).collect();
                }
                v
            }).collect();
            let rest = &kids[kids.len().min(300)..];
            let b = Breakdown::of(ix, id, 40, now);
            let mut top: Vec<_> = b.top.iter().map(|r| r.0).collect();
            top.sort_unstable_by(|a, b| b.cmp(a));
            json!({
                "path": p, "name": file_name_of(&p), "parent": parent_of(&p), "total": total,
                "files": ix.nodes[id as usize].files, "folders": ix.nodes[id as usize].dirs,
                "items": items, "itemCount": kids.len(),
                "restSize": rest.iter().map(|c| ix.nodes[*c as usize].disk()).sum::<u64>(), "restCount": rest.len(),
                "kinds": b.kinds_json(), "ages": b.ages_json(),
                "top": top.iter().map(|(_, i)| entry(ix, *i, &marks)).collect::<Vec<_>>(),
                "source": if indexed { "index" } else { "disk" }, "partial": partial,
            })
        })))
    })
    .await
}

// ---------------------------------------------------------------------------
// Overview
// ---------------------------------------------------------------------------

/// The folders worth knowing about: skips containers whose size is really one child's.
fn landmarks(ix: &Index, want: usize) -> Vec<u32> {
    const CONTAINERS: [&str; 12] = ["users", "appdata", "local", "roaming", "locallow", "program files", "program files (x86)", "programdata", "steamapps", "common", "games", "packages"];
    let home = home_dir().map(|h| key_of(&display_path(&h))).unwrap_or_default();
    let mut heap: BinaryHeap<(u64, u32)> = ix.roots.iter().map(|r| (ix.nodes[*r as usize].size, *r)).collect();
    let mut out = Vec::new();
    while let Some((size, id)) = heap.pop() {
        if out.len() >= want || size < 256 << 20 { break; }
        let n = &ix.nodes[id as usize];
        let kids: Vec<u32> = ix.children(id).filter(|c| ix.nodes[*c as usize].is_dir()).collect();
        let biggest = kids.iter().map(|c| ix.nodes[*c as usize].size).max().unwrap_or(0);
        let name = std::str::from_utf8(ix.lower(n)).unwrap_or("");
        let open = !n.has(OPAQUE) && (n.parent == NONE || biggest * 10 > size * 7 || CONTAINERS.contains(&name) || key_of(&ix.path(id)) == home);
        if open { heap.extend(kids.into_iter().map(|c| (ix.nodes[c as usize].size, c))); } else { out.push(id); }
    }
    out
}

/// Remembers today's folder sizes, so the overview can say what grew.
pub fn record_history(ix: &Index, conn: &Connection) {
    let day = (now_secs() / DAY) as i64;
    let mut rows: Vec<(String, u64)> = Vec::new();
    let mut stack: Vec<(u32, u32)> = ix.roots.iter().map(|r| (*r, 0)).collect();
    while let Some((id, depth)) = stack.pop() {
        let n = &ix.nodes[id as usize];
        if n.size < 100 << 20 && depth > 0 { continue; }
        rows.push((ix.path(id), n.size));
        if depth < 6 && !n.has(OPAQUE) { stack.extend(ix.children(id).filter(|c| ix.nodes[*c as usize].is_dir()).map(|c| (c, depth + 1))); }
    }
    rows.sort_by_key(|r| std::cmp::Reverse(r.1));
    let _ = conn.execute_batch("BEGIN");
    for (p, s) in rows.iter().take(3000) {
        let _ = conn.execute("INSERT OR REPLACE INTO history (day, path, size) VALUES (?1, ?2, ?3)", params![day, p, *s as i64]);
    }
    // Daily detail for five weeks is plenty.
    let _ = conn.execute("DELETE FROM history WHERE day < ?1", params![day - 35]);
    let _ = conn.execute_batch("COMMIT");
}

fn growth(ix: &Index, conn: &Connection) -> Option<Value> {
    let today = (now_secs() / DAY) as i64;
    // Compare with about a week ago, or with the oldest day known so far.
    let day: i64 = conn.query_row("SELECT COALESCE((SELECT MAX(day) FROM history WHERE day <= ?1), (SELECT MIN(day) FROM history WHERE day < ?2))", params![today - 7, today], |r| r.get::<_, Option<i64>>(0)).ok()??;
    let mut s = conn.prepare("SELECT path, size FROM history WHERE day = ?1").ok()?;
    let then: HashMap<String, i64> = s.query_map(params![day], |r| Ok((r.get::<_, String>(0)?, r.get(1)?))).ok()?.flatten().collect();
    let mut grown: Vec<(i64, u32)> = Vec::new();
    let mut total = 0i64;
    let mut stack: Vec<u32> = ix.roots.clone();
    while let Some(id) = stack.pop() {
        let n = &ix.nodes[id as usize];
        let Some(was) = then.get(&ix.path(id)).copied().or((n.size > 300 << 20 && n.parent != NONE).then_some(0)) else { continue };
        let d = n.size as i64 - was;
        if n.parent == NONE { total += d; }
        if was == 0 && n.parent != NONE { if d > 0 { grown.push((d, id)); } continue; }
        // Follow the change down to the folder that caused it.
        let kids: Vec<u32> = if n.has(OPAQUE) { vec![] } else { ix.children(id).filter(|c| ix.nodes[*c as usize].is_dir()).collect() };
        let explained = kids.iter().any(|c| { let k = ix.path(*c); let s = ix.nodes[*c as usize].size as i64; then.get(&k).map_or(s > 300 << 20, |w| (s - w).abs() * 10 > d.abs() * 5) });
        if d.abs() > 100 << 20 && n.parent != NONE && !explained { grown.push((d, id)); }
        stack.extend(kids);
    }
    grown.sort_by_key(|g| std::cmp::Reverse(g.0.abs()));
    Some(json!({
        "days": today - day, "total": total,
        "folders": grown.iter().take(6).map(|(d, id)| json!({ "path": ix.path(*id), "name": ix.name(*id), "delta": d, "size": ix.nodes[*id as usize].size })).collect::<Vec<_>>(),
    }))
}

pub async fn overview(State(st): State<St>) -> ApiResult<Json<Value>> {
    db(&st.clone(), move |conn| {
        let marks = labels(conn);
        let now = now_secs();
        let disks = sys::fixed_drives();
        let ix = st.idx.read();
        let mut all = Breakdown::default();
        let mut drives = Vec::new();
        for d in disks {
            let used = d.total.saturating_sub(d.free);
            let id = ix.find(&d.mount);
            let b = id.map(|id| Breakdown::of(&ix, id, 0, now)).unwrap_or_default();
            let indexed = id.map_or(0, |id| ix.nodes[id as usize].size);
            for i in 0..16 { all.kinds[i].0 += b.kinds[i].0; all.kinds[i].1 += b.kinds[i].1; }
            for i in 0..4 { all.ages[i].0 += b.ages[i].0; all.ages[i].1 += b.ages[i].1; }
            all.packed.0 += b.packed.0; all.packed.1 += b.packed.1;
            drives.push(json!({ "mount": d.mount, "total": d.total, "free": d.free, "external": d.external, "indexed": indexed, "system": used.saturating_sub(indexed), "kinds": b.kinds_json() }));
        }
        // Largest and newest files among the user's own.
        let mut big: BinaryHeap<_> = Default::default();
        for (i, n) in ix.nodes.iter().enumerate() {
            if n.flags & (FREE | DIR | NOISE | LINK | CLOUD) != 0 { continue; }
            if big.len() < 12 || big.peek().is_some_and(|std::cmp::Reverse((k, _))| *k < n.size) {
                big.push(std::cmp::Reverse((n.size, i as u32)));
                if big.len() > 12 { big.pop(); }
            }
        }
        let list = |h: BinaryHeap<std::cmp::Reverse<(u64, u32)>>| h.into_sorted_vec().into_iter().map(|r| entry(&ix, r.0 .1, &marks)).collect::<Vec<_>>();
        Ok(Json(json!({
            "drives": drives, "kinds": all.kinds_json(), "ages": all.ages_json(),
            "folders": landmarks(&ix, 12).into_iter().map(|id| usage_item(&ix, id)).collect::<Vec<_>>(),
            "largest": list(big), "recent": crate::search::news(&ix, 10, now).into_iter().map(|i| entry(&ix, i, &marks)).collect::<Vec<_>>(), "growth": growth(&ix, conn),
        })))
    })
    .await
}

// ---------------------------------------------------------------------------
// Duplicates
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DupReq { scope: Option<String>, min_size: Option<u64> }

fn hash_file(path: &Path, job: &Job) -> std::io::Result<String> {
    let mut f = fs::File::open(path)?;
    let mut h = Sha256::new();
    let mut buf = vec![0u8; 1 << 20];
    loop {
        if job.cancelled() { return Err(std::io::ErrorKind::Interrupted.into()); }
        let n = f.read(&mut buf)?;
        if n == 0 { break; }
        h.update(&buf[..n]);
        job.add_bytes(n as u64);
    }
    Ok(h.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

/// Start, middle and end of a file: rules out nearly every false match without reading it all.
fn fingerprint(path: &Path, size: u64) -> std::io::Result<Vec<u8>> {
    const PART: u64 = 32 * 1024;
    let mut f = fs::File::open(path)?;
    let mut h = Sha256::new();
    for at in [0, size / 2, size.saturating_sub(PART)] {
        f.seek(SeekFrom::Start(at))?;
        let mut b = Vec::with_capacity(PART as usize);
        (&mut f).take(PART).read_to_end(&mut b)?;
        h.update(&b);
    }
    Ok(h.finalize().to_vec())
}

fn looks_like_copy(name: &str) -> bool {
    let stem = name.rsplit_once('.').map_or(name, |x| x.0).trim_end().to_lowercase();
    if stem.contains("copy") || stem.contains("copie") || stem.contains("kopie") || stem.contains("duplicate") { return true; }
    stem.ends_with(')') && stem.rfind('(').is_some_and(|i| { let d = &stem[i + 1..stem.len() - 1]; (1..=2).contains(&d.len()) && d.chars().all(|c| c.is_ascii_digit()) })
}

/// Which copy should stay? Higher is better.
fn keep_score(path: &str, mtime: u64) -> i64 {
    let low = path.to_lowercase();
    let has = |s: &str| low.contains(&format!("\\{s}\\"));
    let mut s = 0;
    if looks_like_copy(&file_name_of(path)) { s -= 60; }
    if has("downloads") || has("temp") || has("tmp") { s -= 40; }
    if has("desktop") || has("backup") || has("backups") || has("old") || has("archives") { s -= 15; }
    if ["documents", "pictures", "videos", "music", "projects"].iter().any(|d| has(d)) { s += 15; }
    s -= low.matches('\\').count() as i64;
    // Between equals, the original is the older one.
    s * 1_000_000 - (mtime / 3600) as i64
}

pub async fn find_duplicates(State(st): State<St>, Json(req): Json<DupReq>) -> ApiResult<Json<Value>> {
    let min = req.min_size.unwrap_or(1 << 20).max(1);
    let job = st.jobs.create("duplicates", "Looking for duplicate files");
    let id = job.id;
    let st = st.clone();
    tokio::task::spawn_blocking(move || {
        match duplicates(&st, &job, req.scope.as_deref(), min) {
            Ok(v) => { job.set_result(v); if job.cancelled() { job.finish_cancelled() } else { job.finish_ok() } }
            Err(e) => job.finish_err(e),
        }
    });
    Ok(Json(json!({ "id": id })))
}

struct Dup { path: String, mtime: u64, project: bool }

fn duplicates(st: &St, job: &Job, scope: Option<&str>, min: u64) -> Result<Value, String> {
    let conn = open_db(&st.db_path).map_err(|e| e.to_string())?;

    // Same size, and the user's own: files inside programs are copies on purpose.
    let mut by_size: HashMap<u64, Vec<Dup>> = HashMap::new();
    {
        let ix = st.idx.read();
        let roots = match scope.map(str::trim).filter(|s| !s.is_empty()) {
            Some(s) => vec![ix.covers(&display_path(&norm_path(s))).ok_or("This folder is not indexed yet")?],
            None => ix.roots.clone(),
        };
        let mut sizes: HashMap<u64, Vec<u32>> = HashMap::new();
        for r in roots {
            ix.walk(r, |id, n| if n.flags & (DIR | NOISE | LINK | CLOUD) == 0 && n.size >= min { sizes.entry(n.size).or_default().push(id); });
        }
        let mut in_project: HashMap<u32, bool> = HashMap::new();
        for (size, ids) in sizes.into_iter().filter(|(_, v)| v.len() > 1) {
            let v = ids.into_iter().map(|id| {
                let parent = ix.nodes[id as usize].parent;
                let project = *in_project.entry(parent).or_insert_with(|| {
                    let mut cur = parent;
                    while cur != NONE { if ix.child(cur, ".git").is_some() { return true; } cur = ix.nodes[cur as usize].parent; }
                    false
                });
                Dup { path: ix.path(id), mtime: ix.nodes[id as usize].mtime as u64, project }
            }).collect();
            by_size.insert(size, v);
        }
    }
    let mut candidates: Vec<(u64, Vec<Dup>)> = by_size.into_iter().collect();
    candidates.sort_by_key(|(s, v)| std::cmp::Reverse(s * v.len() as u64));
    job.total.store(candidates.iter().map(|c| c.1.len() as u64).sum(), Ordering::Relaxed);

    // Pass 1: compare three small samples. Pass 2: read the survivors completely.
    let mut likely: Vec<(u64, Vec<Dup>)> = Vec::new();
    for (size, files) in candidates {
        let mut groups: HashMap<Vec<u8>, Vec<Dup>> = HashMap::new();
        let mut same_file = HashSet::new();
        for d in files {
            if job.cancelled() { return Ok(json!({ "groups": [], "totalGroups": 0, "wasted": 0 })); }
            job.set_current(&file_name_of(&d.path));
            job.tick();
            let p = Path::new(&d.path);
            // Hard links are one file with two names: deleting one frees nothing.
            if sys::file_id(p).is_some_and(|id| !same_file.insert(id)) { continue; }
            if let Ok(f) = fingerprint(p, size) { groups.entry(f).or_default().push(d); }
        }
        likely.extend(groups.into_values().filter(|g| g.len() > 1).map(|g| (size, g)));
    }
    likely.sort_by_key(|(s, v)| std::cmp::Reverse(s * (v.len() as u64 - 1)));
    job.bytes_total.store(likely.iter().map(|(s, v)| s * v.len() as u64).sum(), Ordering::Relaxed);

    let mut groups: Vec<Value> = Vec::new();
    let mut wasted = 0u64;
    'all: for (size, files) in likely {
        let mut same: HashMap<String, Vec<Dup>> = HashMap::new();
        for d in files {
            if job.cancelled() { break 'all; }
            job.set_current(&file_name_of(&d.path));
            let key = key_of(&d.path);
            let known: Option<String> = conn.query_row("SELECT hash FROM hashes WHERE path_lower = ?1 AND size = ?2 AND mtime = ?3", params![key, size as i64, d.mtime as i64], |r| r.get(0)).ok();
            let hash = match known {
                Some(h) => { job.add_bytes(size); h }
                None => {
                    let Ok(h) = hash_file(Path::new(&d.path), job) else { continue };
                    let _ = conn.execute("INSERT OR REPLACE INTO hashes (path_lower, size, mtime, hash) VALUES (?1, ?2, ?3, ?4)", params![key, size as i64, d.mtime as i64, h]);
                    h
                }
            };
            same.entry(hash).or_default().push(d);
        }
        for (hash, mut v) in same.into_iter().filter(|(_, v)| v.len() > 1) {
            v.sort_by_key(|d| std::cmp::Reverse(keep_score(&d.path, d.mtime)));
            wasted += size * (v.len() as u64 - 1);
            // The first file stays. Copies inside code projects are never suggested.
            let list: Vec<Value> = v.iter().enumerate().map(|(i, d)| json!({ "path": d.path, "name": file_name_of(&d.path), "mtime": d.mtime, "project": d.project, "suggest": i > 0 && !d.project })).collect();
            groups.push(json!({ "hash": hash, "size": size, "files": list }));
        }
    }
    let total = groups.len();
    groups.truncate(500);
    Ok(json!({ "groups": groups, "totalGroups": total, "wasted": wasted }))
}

// ---------------------------------------------------------------------------
// Content search
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GrepReq {
    path: String,
    query: String,
    regex: Option<bool>,
    case_sensitive: Option<bool>,
    exts: Option<Vec<String>>,
    max_results: Option<usize>,
    id: u64,
}

pub async fn grep(State(st): State<St>, Json(req): Json<GrepReq>) -> ApiResult<Json<Value>> {
    if req.query.is_empty() { return Err(ApiError::bad("Enter something to search for")); }
    let pattern = if req.regex.unwrap_or(false) { req.query.clone() } else { regex::escape(&req.query) };
    let re = regex::RegexBuilder::new(&pattern)
        .case_insensitive(!req.case_sensitive.unwrap_or(false))
        .size_limit(10 << 20)
        .build()
        .map_err(|e| ApiError::bad(format!("Invalid pattern: {e}")))?;
    st.grep_latest.store(req.id, Ordering::SeqCst);
    let root = norm_path(&req.path);
    let exts: Vec<String> = req.exts.unwrap_or_default().into_iter().map(|e| e.trim().trim_start_matches('.').to_lowercase()).filter(|e| !e.is_empty()).collect();
    let max = req.max_results.unwrap_or(500).clamp(10, 3000);
    let my_id = req.id;

    blocking(move || {
        let started = Instant::now();
        let deadline = started + Duration::from_secs(25);
        let mut matches: Vec<Value> = Vec::new();
        let (mut scanned, mut matched_files) = (0u64, 0u64);
        let mut truncated = false;

        let walker = WalkDir::new(&root).follow_links(false).into_iter().filter_entry(|e| {
            let n = e.file_name().to_string_lossy();
            !(e.file_type().is_dir() && [".git", "node_modules", "$RECYCLE.BIN", "System Volume Information", "__pycache__", ".venv", "DerivedDataCache"].iter().any(|s| n == *s))
        });
        for entry in walker.filter_map(|e| e.ok()) {
            if !entry.file_type().is_file() { continue; }
            if st.grep_latest.load(Ordering::SeqCst) != my_id { return Err(ApiError::conflict("Superseded by a newer search")); }
            if Instant::now() > deadline { truncated = true; break; }
            let path = entry.path();
            if !exts.is_empty() && !exts.contains(&ext_of(&path.to_string_lossy())) { continue; }
            let Ok(md) = entry.metadata() else { continue };
            if md.len() == 0 || md.len() > 5 * 1024 * 1024 { continue; }
            let Ok(bytes) = fs::read(path) else { continue };
            if bytes.iter().take(8192).any(|b| *b == 0) { continue; }
            scanned += 1;
            let text = String::from_utf8_lossy(&bytes);
            let mut hits_here = 0;
            for (i, line) in text.lines().enumerate() {
                if let Some(m) = re.find(line) {
                    let line_trim: String = line.chars().take(300).collect();
                    matches.push(json!({
                        "path": display_path(path), "line": i + 1,
                        "col": line[..m.start()].chars().count() + 1, "len": line[m.start()..m.end()].chars().count(),
                        "text": line_trim,
                    }));
                    hits_here += 1;
                    if hits_here >= 20 || matches.len() >= max { break; }
                }
            }
            if hits_here > 0 { matched_files += 1; }
            if matches.len() >= max { truncated = true; break; }
        }
        Ok(Json(json!({
            "matches": matches, "scanned": scanned, "matchedFiles": matched_files,
            "truncated": truncated, "tookMs": started.elapsed().as_millis() as u64,
        })))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_the_original() {
        let best = |v: &[(&str, u64)]| v.iter().max_by_key(|(p, m)| keep_score(p, *m)).unwrap().0.to_string();
        assert_eq!(best(&[("C:\\Users\\me\\Downloads\\a.jpg", 1), ("C:\\Users\\me\\Pictures\\2024\\a.jpg", 99999)]), "C:\\Users\\me\\Pictures\\2024\\a.jpg");
        assert_eq!(best(&[("C:\\x\\a (1).jpg", 1), ("C:\\x\\a.jpg", 99999)]), "C:\\x\\a.jpg");
        assert_eq!(best(&[("C:\\x\\b.jpg", 9_000_000), ("C:\\x\\a.jpg", 1)]), "C:\\x\\a.jpg");
        assert!(looks_like_copy("photo - Copy.png") && looks_like_copy("x (12).zip"));
        assert!(!looks_like_copy("Album (2019).zip") && !looks_like_copy("notes.txt"));
    }

    #[test]
    fn landmarks_skip_containers() {
        let d = |n: &str| Item { name: n.into(), dir: true, ..Default::default() };
        let f = |n: &str, gb: u64| Item { name: n.into(), size: gb << 30, ..Default::default() };
        let mut ix = Index::default();
        let r = ix.add_root("D:\\");
        ix.sync(r, &[d("Games"), d("Wrapper")]);
        let g = ix.find("D:\\Games").unwrap();
        ix.sync(g, &[d("One"), d("Two")]);
        ix.sync(ix.find("D:\\Games\\One").unwrap(), &[f("a.pak", 40)]);
        ix.sync(ix.find("D:\\Games\\Two").unwrap(), &[f("b.pak", 30)]);
        let w = ix.find("D:\\Wrapper").unwrap();
        ix.sync(w, &[d("Real"), f("small", 1)]);
        ix.sync(ix.find("D:\\Wrapper\\Real").unwrap(), &[f("c", 20)]);
        let names: Vec<_> = landmarks(&ix, 10).into_iter().map(|i| ix.name(i).to_string()).collect();
        assert_eq!(names, ["One", "Two", "Real"]);
    }
}
