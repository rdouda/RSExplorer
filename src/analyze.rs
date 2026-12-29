//! Disk analysis: folder sizes, space usage, duplicates, empty folders and content search.

use crate::common::*;
use crate::index;
use axum::{
    extract::{Query, State},
    response::Json,
};
use rusqlite::{params, params_from_iter, types::Value as Sql};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs,
    io::Read,
    path::Path,
    sync::atomic::Ordering,
    time::{Duration, Instant},
};
use walkdir::WalkDir;

#[derive(Deserialize)]
pub struct PathQ { path: String }

/// (bytes, files, folders, finished_in_time)
fn walk_size(p: &Path, deadline: Instant) -> (u64, u64, u64, bool) {
    let (mut size, mut files, mut folders) = (0u64, 0u64, 0u64);
    for (i, e) in WalkDir::new(p).min_depth(1).follow_links(false).into_iter().filter_map(|e| e.ok()).enumerate() {
        if i % 512 == 0 && Instant::now() > deadline { return (size, files, folders, false); }
        if e.file_type().is_dir() { folders += 1; }
        else if e.file_type().is_file() {
            files += 1;
            size += e.metadata().map(|m| m.len()).unwrap_or(0);
        }
    }
    (size, files, folders, true)
}

fn indexed_size(conn: &rusqlite::Connection, p: &str) -> rusqlite::Result<(u64, u64, u64)> {
    let (lo, hi) = prefix_range(&with_sep(&key_of(p)));
    conn.query_row(
        "SELECT COALESCE(SUM(CASE WHEN is_dir = 0 THEN size ELSE 0 END), 0),
                COALESCE(SUM(CASE WHEN is_dir = 0 THEN 1 ELSE 0 END), 0),
                COALESCE(SUM(CASE WHEN is_dir = 1 THEN 1 ELSE 0 END), 0)
         FROM files WHERE path_lower >= ?1 AND path_lower < ?2",
        params![lo, hi],
        |r| Ok((r.get::<_, i64>(0)? as u64, r.get::<_, i64>(1)? as u64, r.get::<_, i64>(2)? as u64)),
    )
}

pub async fn dir_size(State(st): State<St>, Query(q): Query<PathQ>) -> ApiResult<Json<Value>> {
    let p = display_path(&norm_path(&q.path));
    db(&st, move |conn| {
        if index::is_indexed(conn, &p) {
            let (size, files, folders) = indexed_size(conn, &p)?;
            return Ok(Json(json!({ "size": size, "files": files, "folders": folders, "source": "index", "partial": false })));
        }
        let (size, files, folders, done) = walk_size(Path::new(&p), Instant::now() + Duration::from_secs(12));
        Ok(Json(json!({ "size": size, "files": files, "folders": folders, "source": "disk", "partial": !done })))
    })
    .await
}

/// What is taking the space inside a folder? Direct children with recursive sizes.
pub async fn usage(State(st): State<St>, Query(q): Query<PathQ>) -> ApiResult<Json<Value>> {
    let p = norm_path(&q.path);
    db(&st, move |conn| {
        let disp = display_path(&p);
        let indexed = index::is_indexed(conn, &disp);
        let deadline = Instant::now() + Duration::from_secs(12);
        let rd = fs::read_dir(&p)?;
        let mut items: Vec<Value> = Vec::new();
        let mut any_partial = false;
        for item in rd.flatten() {
            let Ok(md) = fs::symlink_metadata(item.path()) else { continue };
            let name = item.file_name().to_string_lossy().to_string();
            let path = display_path(&item.path());
            if md.is_dir() {
                let (size, files, folders, partial) = if indexed {
                    let (s, f, d) = indexed_size(conn, &path)?;
                    (s, f, d, false)
                } else {
                    let (s, f, d, done) = walk_size(&item.path(), deadline);
                    (s, f, d, !done)
                };
                any_partial |= partial;
                items.push(json!({ "name": name, "path": path, "isDir": true, "size": size, "files": files, "folders": folders, "partial": partial }));
            } else if md.is_file() {
                items.push(json!({ "name": name, "path": path, "isDir": false, "size": md.len(), "files": 1, "folders": 0, "ext": ext_of(&path) }));
            }
        }
        items.sort_by(|a, b| b["size"].as_u64().cmp(&a["size"].as_u64()));
        let total: u64 = items.iter().map(|i| i["size"].as_u64().unwrap_or(0)).sum();
        Ok(Json(json!({
            "path": disp, "name": file_name_of(&disp), "parent": parent_of(&disp),
            "total": total, "items": items, "source": if indexed { "index" } else { "disk" }, "partial": any_partial,
        })))
    })
    .await
}

// ---------------------------------------------------------------------------
// Empty folders
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
pub struct ScopeQ { scope: Option<String> }

pub async fn empty_dirs(State(st): State<St>, Query(q): Query<ScopeQ>) -> ApiResult<Json<Value>> {
    db(&st, move |conn| {
        let mut sql = String::new();
        let mut args: Vec<Sql> = Vec::new();
        if let Some(s) = q.scope.as_ref().map(|s| s.trim()).filter(|s| !s.is_empty()) {
            let (lo, hi) = prefix_range(&with_sep(&key_of(&display_path(&norm_path(s)))));
            sql.push_str(" AND f.path_lower >= ? AND f.path_lower < ?");
            args.push(Sql::Text(lo));
            args.push(Sql::Text(hi));
        }
        let mut stmt = conn.prepare(&format!(
            "SELECT f.path, f.name, f.mtime FROM files f
             WHERE f.is_dir = 1{sql} AND NOT EXISTS (SELECT 1 FROM files c WHERE c.parent_lower = f.path_lower)
             ORDER BY f.path_lower LIMIT 3000"
        ))?;
        let list: Vec<Value> = stmt
            .query_map(params_from_iter(args), |r| {
                Ok(json!({ "path": r.get::<_, String>(0)?, "name": r.get::<_, String>(1)?, "mtime": r.get::<_, i64>(2)? }))
            })?
            .filter_map(|r| r.ok())
            .collect();
        Ok(Json(json!({ "folders": list })))
    })
    .await
}

// ---------------------------------------------------------------------------
// Duplicates (index-driven: group by size, then confirm by hashing)
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DupReq { scope: Option<String>, min_size: Option<u64> }

fn hash_file(path: &Path, limit: Option<u64>, job: &Job) -> std::io::Result<String> {
    let f = fs::File::open(path)?;
    let mut reader: Box<dyn Read> = match limit { Some(n) => Box::new(f.take(n)), None => Box::new(f) };
    let mut h = Sha256::new();
    let mut buf = vec![0u8; 1 << 20];
    loop {
        if job.cancelled() { return Err(std::io::Error::new(std::io::ErrorKind::Interrupted, "Cancelled")); }
        let n = reader.read(&mut buf)?;
        if n == 0 { break; }
        h.update(&buf[..n]);
    }
    Ok(h.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

pub async fn find_duplicates(State(st): State<St>, Json(req): Json<DupReq>) -> ApiResult<Json<Value>> {
    let min = req.min_size.unwrap_or(100 * 1024) as i64;
    let job = st.jobs.create("duplicates", "Looking for duplicate files");
    let id = job.id;
    let st2 = st.clone();

    tokio::task::spawn_blocking(move || {
        let run = || -> Result<Value, String> {
            let conn = open_db(&st2.db_path).map_err(|e| e.to_string())?;
            let mut scope_sql = String::new();
            let mut scope_args: Vec<Sql> = Vec::new();
            if let Some(s) = req.scope.as_ref().map(|s| s.trim()).filter(|s| !s.is_empty()) {
                let (lo, hi) = prefix_range(&with_sep(&key_of(&display_path(&norm_path(s)))));
                scope_sql = " AND path_lower >= ? AND path_lower < ?".into();
                scope_args = vec![Sql::Text(lo), Sql::Text(hi)];
            }
            let mut a = vec![Sql::Integer(min)];
            a.extend(scope_args.clone());
            let mut stmt = conn
                .prepare(&format!(
                    "SELECT size FROM files WHERE is_dir = 0 AND size >= ?{scope_sql} GROUP BY size HAVING COUNT(*) > 1 ORDER BY size DESC LIMIT 5000"
                ))
                .map_err(|e| e.to_string())?;
            let sizes: Vec<i64> = stmt.query_map(params_from_iter(a), |r| r.get(0)).map_err(|e| e.to_string())?.filter_map(|r| r.ok()).collect();

            // Candidate files per size.
            let mut candidates: Vec<(i64, Vec<(String, i64)>)> = Vec::new();
            let mut total_files = 0u64;
            for s in sizes {
                let mut a = vec![Sql::Integer(s)];
                a.extend(scope_args.clone());
                let mut q = conn
                    .prepare(&format!("SELECT path, mtime FROM files WHERE is_dir = 0 AND size = ?{scope_sql}"))
                    .map_err(|e| e.to_string())?;
                let rows: Vec<(String, i64)> = q.query_map(params_from_iter(a), |r| Ok((r.get(0)?, r.get(1)?))).map_err(|e| e.to_string())?.filter_map(|r| r.ok()).collect();
                total_files += rows.len() as u64;
                candidates.push((s, rows));
            }
            st2_job(&st2, id, |j| j.total.store(total_files, Ordering::Relaxed));
            let job = st2.jobs.get(id).ok_or("job vanished")?;

            let mut groups: Vec<Value> = Vec::new();
            for (size, files) in candidates {
                if job.cancelled() { break; }
                // Cheap pass: hash the first 64 KB, then confirm only the survivors in full.
                let mut by_head: HashMap<String, Vec<(String, i64)>> = HashMap::new();
                for (path, mtime) in files {
                    job.set_current(&file_name_of(&path));
                    job.tick();
                    match hash_file(Path::new(&path), Some(64 * 1024), &job) {
                        Ok(h) => by_head.entry(h).or_default().push((path, mtime)),
                        Err(e) if e.kind() == std::io::ErrorKind::Interrupted => break,
                        Err(_) => {}
                    }
                }
                for (_, same_head) in by_head.into_iter().filter(|(_, v)| v.len() > 1) {
                    let mut by_full: HashMap<String, Vec<(String, i64)>> = HashMap::new();
                    for (path, mtime) in same_head {
                        if let Ok(h) = hash_file(Path::new(&path), None, &job) {
                            by_full.entry(h).or_default().push((path, mtime));
                        }
                        job.add_bytes(size as u64);
                    }
                    for (hash, same) in by_full.into_iter().filter(|(_, v)| v.len() > 1) {
                        let list: Vec<Value> = same.into_iter().map(|(p, m)| json!({ "path": p, "name": file_name_of(&p), "mtime": m })).collect();
                        groups.push(json!({ "hash": hash, "size": size, "files": list }));
                    }
                }
            }
            groups.sort_by(|a, b| {
                let waste = |g: &Value| g["size"].as_u64().unwrap_or(0) * (g["files"].as_array().map_or(1, |f| f.len()) as u64 - 1);
                waste(b).cmp(&waste(a))
            });
            let wasted: u64 = groups
                .iter()
                .map(|g| g["size"].as_u64().unwrap_or(0) * (g["files"].as_array().map_or(1, |f| f.len()) as u64 - 1))
                .sum();
            let total_groups = groups.len();
            groups.truncate(500);
            Ok(json!({ "groups": groups, "totalGroups": total_groups, "wasted": wasted }))
        };
        let job = st2.jobs.get(id);
        if let Some(job) = job {
            match run() {
                Ok(v) => {
                    job.set_result(v);
                    if job.cancelled() { job.finish_cancelled() } else { job.finish_ok() }
                }
                Err(e) => job.finish_err(e),
            }
        }
    });
    Ok(Json(json!({ "id": id })))
}

fn st2_job(st: &St, id: u64, f: impl FnOnce(&Job)) {
    if let Some(j) = st.jobs.get(id) { f(&j); }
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
            !(e.file_type().is_dir() && (n == ".git" || n == "node_modules" || n == "$RECYCLE.BIN" || n == "System Volume Information"))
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
