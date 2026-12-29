//! The SQLite metadata index: schema, background indexer, search and statistics.

use crate::common::*;
use axum::{
    extract::{Query, State},
    response::Json,
};
use rusqlite::{params, params_from_iter, types::Value as Sql, Connection};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    sync::atomic::Ordering,
};
use walkdir::{DirEntry, WalkDir};

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

pub fn init_db(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch("PRAGMA journal_mode=WAL;")?;
    conn.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS files (
            path         TEXT NOT NULL,
            path_lower   TEXT NOT NULL UNIQUE,
            parent_lower TEXT NOT NULL,
            name         TEXT NOT NULL,
            name_lower   TEXT NOT NULL,
            ext          TEXT NOT NULL DEFAULT '',
            is_dir       INTEGER NOT NULL,
            size         INTEGER NOT NULL DEFAULT 0,
            mtime        INTEGER NOT NULL DEFAULT 0,
            gen          INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_files_parent ON files(parent_lower);
        CREATE INDEX IF NOT EXISTS idx_files_name   ON files(name_lower);
        CREATE INDEX IF NOT EXISTS idx_files_ext    ON files(ext);
        CREATE INDEX IF NOT EXISTS idx_files_size   ON files(size);
        CREATE INDEX IF NOT EXISTS idx_files_mtime  ON files(mtime);

        CREATE TABLE IF NOT EXISTS roots (
            path       TEXT NOT NULL,
            path_lower TEXT PRIMARY KEY,
            indexed_at INTEGER NOT NULL,
            file_count INTEGER NOT NULL,
            total_size INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS labels (
            path         TEXT NOT NULL,
            path_lower   TEXT PRIMARY KEY,
            parent_lower TEXT NOT NULL,
            color        TEXT,
            star         INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_labels_parent ON labels(parent_lower);

        CREATE TABLE IF NOT EXISTS kv (
            key   TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );
        "#,
    )?;
    let has_gen: i64 = conn.query_row(
        "SELECT COUNT(*) FROM pragma_table_info('files') WHERE name = 'gen'",
        [],
        |r| r.get(0),
    )?;
    if has_gen == 0 {
        conn.execute("ALTER TABLE files ADD COLUMN gen INTEGER NOT NULL DEFAULT 0", [])?;
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Indexer
// ---------------------------------------------------------------------------

pub struct IndexOpts {
    pub ignore: HashSet<String>,
    pub skip_hidden: bool,
}

#[cfg(windows)]
fn is_reparse_point(e: &DirEntry) -> bool {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    e.metadata()
        .map(|m| m.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0)
        .unwrap_or(false)
}

#[cfg(not(windows))]
fn is_reparse_point(_e: &DirEntry) -> bool { false }

fn should_skip(e: &DirEntry, o: &IndexOpts) -> bool {
    if e.depth() == 0 { return false; }
    let name = e.file_name().to_string_lossy().to_lowercase();
    if e.file_type().is_dir() {
        if is_reparse_point(e) { return true; }
        if matches!(
            name.as_str(),
            "$recycle.bin" | "system volume information" | "$windows.~bt" | "$windows.~ws"
        ) {
            return true;
        }
    }
    if o.ignore.contains(&name) { return true; }
    o.skip_hidden && name.starts_with('.')
}

const UPSERT_SQL: &str = "INSERT INTO files (path, path_lower, parent_lower, name, name_lower, ext, is_dir, size, mtime, gen)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
     ON CONFLICT(path_lower) DO UPDATE SET
        path = excluded.path, parent_lower = excluded.parent_lower, name = excluded.name,
        name_lower = excluded.name_lower, ext = excluded.ext, is_dir = excluded.is_dir,
        size = excluded.size, mtime = excluded.mtime, gen = excluded.gen";

fn index_root(
    st: &AppState,
    root: &Path,
    opts: &IndexOpts,
    gen: i64,
    scanned: &mut u64,
    added: &mut u64,
) -> Result<(), String> {
    let conn = open_db(&st.db_path).map_err(|e| e.to_string())?;
    let root_display = display_path(root);
    let root_key = with_sep(&key_of(&root_display));
    let mut total_size: u64 = 0;
    let mut files_here: u64 = 0;

    conn.execute_batch("BEGIN").map_err(|e| e.to_string())?;
    {
        let mut up = conn.prepare_cached(UPSERT_SQL).map_err(|e| e.to_string())?;
        let walker = WalkDir::new(root)
            .min_depth(1)
            .follow_links(false)
            .into_iter()
            .filter_entry(|e| !should_skip(e, opts));

        for item in walker.filter_map(|e| e.ok()) {
            if *scanned % 512 == 0 && st.idx.cancel.load(Ordering::Relaxed) {
                drop(up);
                let _ = conn.execute_batch("COMMIT");
                return Err("Cancelled".into());
            }
            let md = match item.metadata() { Ok(m) => m, Err(_) => continue };
            *scanned += 1;
            let is_dir = item.file_type().is_dir();
            let path = display_path(item.path());
            let name = item.file_name().to_string_lossy().to_string();
            let parent = parent_of(&path).unwrap_or_else(|| root_display.clone());
            let ext = if is_dir { String::new() } else { ext_of(&path) };
            let size = if is_dir { 0 } else { md.len() };
            if !is_dir {
                *added += 1;
                files_here += 1;
                total_size += size;
            }
            up.execute(params![
                path,
                key_of(&path),
                key_of(&parent),
                name,
                name.to_lowercase(),
                ext,
                is_dir as i64,
                size as i64,
                mtime_secs(&md) as i64,
                gen
            ])
            .map_err(|e| e.to_string())?;

            if *scanned % 256 == 0 {
                st.idx.scanned.store(*scanned, Ordering::Relaxed);
                st.idx.added.store(*added, Ordering::Relaxed);
                if let Ok(mut cur) = st.idx.current.lock() { *cur = parent.clone(); }
            }
            if *scanned % 5000 == 0 {
                conn.execute_batch("COMMIT; BEGIN").map_err(|e| e.to_string())?;
            }
        }
    }
    // Anything under this root that this run did not see has been deleted from disk.
    let (lo, hi) = prefix_range(&root_key);
    conn.execute(
        "DELETE FROM files WHERE path_lower >= ?1 AND path_lower < ?2 AND gen <> ?3",
        params![lo, hi, gen],
    )
    .map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT INTO roots (path, path_lower, indexed_at, file_count, total_size)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(path_lower) DO UPDATE SET path = excluded.path, indexed_at = excluded.indexed_at,
            file_count = excluded.file_count, total_size = excluded.total_size",
        params![root_display, root_key, now_secs() as i64, files_here as i64, total_size as i64],
    )
    .map_err(|e| e.to_string())?;
    conn.execute_batch("COMMIT").map_err(|e| e.to_string())?;
    st.idx.scanned.store(*scanned, Ordering::Relaxed);
    st.idx.added.store(*added, Ordering::Relaxed);
    Ok(())
}

fn run_queue(st: St, roots: Vec<PathBuf>, opts: IndexOpts) {
    let gen_base = now_secs() as i64 * 1000;
    let (mut scanned, mut added) = (0u64, 0u64);
    for (i, root) in roots.iter().enumerate() {
        if st.idx.cancel.load(Ordering::Relaxed) { break; }
        let display = display_path(root);
        *st.idx.root.lock().unwrap() = display.clone();
        *st.idx.current.lock().unwrap() = display;
        if let Err(e) = index_root(&st, root, &opts, gen_base + i as i64, &mut scanned, &mut added) {
            if e != "Cancelled" {
                *st.idx.error.lock().unwrap() = Some(e);
            }
            break;
        }
        st.idx.queue_done.fetch_add(1, Ordering::Relaxed);
    }
    st.idx.running.store(false, Ordering::SeqCst);
    st.idx.finished_at.store(now_secs(), Ordering::SeqCst);
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexReq {
    path: Option<String>,
    paths: Option<Vec<String>>,
    ignore: Option<Vec<String>>,
    skip_hidden: Option<bool>,
}

pub async fn start_index(State(st): State<St>, Json(req): Json<IndexReq>) -> ApiResult<Json<Value>> {
    if st.idx.running.load(Ordering::SeqCst) {
        return Err(ApiError::conflict("An index job is already running"));
    }
    let mut list: Vec<String> = req.paths.unwrap_or_default();
    if let Some(p) = req.path { list.push(p); }
    let roots: Vec<PathBuf> = list.iter().map(|p| norm_path(p)).filter(|p| p.is_dir()).collect();
    if roots.is_empty() {
        return Err(ApiError::bad("Folder does not exist"));
    }
    let opts = IndexOpts {
        ignore: req.ignore.unwrap_or_default().into_iter().map(|s| s.trim().to_lowercase()).filter(|s| !s.is_empty()).collect(),
        skip_hidden: req.skip_hidden.unwrap_or(false),
    };

    let first = display_path(&roots[0]);
    st.idx.running.store(true, Ordering::SeqCst);
    st.idx.cancel.store(false, Ordering::SeqCst);
    st.idx.scanned.store(0, Ordering::SeqCst);
    st.idx.added.store(0, Ordering::SeqCst);
    st.idx.queue_total.store(roots.len() as u64, Ordering::SeqCst);
    st.idx.queue_done.store(0, Ordering::SeqCst);
    st.idx.started_at.store(now_secs(), Ordering::SeqCst);
    st.idx.finished_at.store(0, Ordering::SeqCst);
    *st.idx.root.lock().unwrap() = first.clone();
    *st.idx.current.lock().unwrap() = first.clone();
    *st.idx.error.lock().unwrap() = None;

    let st2 = st.clone();
    tokio::task::spawn_blocking(move || run_queue(st2, roots, opts));
    Ok(Json(json!({ "ok": true, "root": first })))
}

pub async fn index_status(State(st): State<St>) -> Json<Value> {
    let i = &st.idx;
    Json(json!({
        "running": i.running.load(Ordering::SeqCst),
        "root": i.root.lock().unwrap().clone(),
        "current": i.current.lock().unwrap().clone(),
        "scanned": i.scanned.load(Ordering::Relaxed),
        "added": i.added.load(Ordering::Relaxed),
        "queueTotal": i.queue_total.load(Ordering::Relaxed),
        "queueDone": i.queue_done.load(Ordering::Relaxed),
        "error": i.error.lock().unwrap().clone(),
        "startedAt": i.started_at.load(Ordering::SeqCst),
        "finishedAt": i.finished_at.load(Ordering::SeqCst),
    }))
}

pub async fn index_cancel(State(st): State<St>) -> Json<Value> {
    st.idx.cancel.store(true, Ordering::SeqCst);
    Json(json!({ "ok": true }))
}

#[derive(Deserialize)]
pub struct PathBody { pub path: String }

pub async fn remove_root(State(st): State<St>, Json(req): Json<PathBody>) -> ApiResult<Json<Value>> {
    if st.idx.running.load(Ordering::SeqCst) {
        return Err(ApiError::conflict("Wait for the running index job to finish"));
    }
    let key = with_sep(&key_of(&display_path(&norm_path(&req.path))));
    db(&st, move |c| {
        let (lo, hi) = prefix_range(&key);
        c.execute("DELETE FROM files WHERE path_lower >= ?1 AND path_lower < ?2", params![lo, hi])?;
        c.execute("DELETE FROM roots WHERE path_lower = ?1", params![key])?;
        Ok(Json(json!({ "ok": true })))
    })
    .await
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchQuery {
    q: Option<String>,
    ext: Option<String>,
    kind: Option<String>,
    min_size: Option<u64>,
    max_size: Option<u64>,
    days: Option<u64>,
    scope: Option<String>,
    sort: Option<String>,
    dir: Option<String>,
    limit: Option<u32>,
    offset: Option<u32>,
    label: Option<String>,
    star: Option<u8>,
}

#[derive(Deserialize)]
pub struct ScopeQuery { pub scope: Option<String> }

fn scope_clause(scope: &Option<String>, col: &str, sql: &mut String, args: &mut Vec<Sql>) {
    if let Some(s) = scope.as_ref().map(|s| s.trim()).filter(|s| !s.is_empty()) {
        let key = with_sep(&key_of(&display_path(&norm_path(s))));
        let (lo, hi) = prefix_range(&key);
        sql.push_str(&format!(" AND {col} >= ? AND {col} < ?"));
        args.push(Sql::Text(lo));
        args.push(Sql::Text(hi));
    }
}

/// `report "final draft" -old` → [(false, "report"), (false, "final draft"), (true, "old")]
fn parse_terms(q: &str) -> Vec<(bool, String)> {
    let mut out = Vec::new();
    let (mut cur, mut in_quote, mut neg) = (String::new(), false, false);
    let flush = |cur: &mut String, neg: &mut bool, out: &mut Vec<(bool, String)>| {
        if !cur.is_empty() { out.push((*neg, std::mem::take(cur))); }
        *neg = false;
    };
    for c in q.chars() {
        match c {
            '"' => in_quote = !in_quote,
            c if c.is_whitespace() && !in_quote => flush(&mut cur, &mut neg, &mut out),
            '-' if cur.is_empty() && !in_quote => neg = true,
            c => cur.push(c),
        }
    }
    flush(&mut cur, &mut neg, &mut out);
    out
}

pub fn row_entry(r: &rusqlite::Row) -> rusqlite::Result<Entry> {
    Ok(Entry {
        path: r.get(0)?,
        name: r.get(1)?,
        is_dir: r.get::<_, i64>(2)? != 0,
        size: r.get::<_, i64>(3)? as u64,
        mtime: r.get::<_, i64>(4)? as u64,
        ext: r.get(5)?,
        label: r.get(6)?,
        star: r.get::<_, Option<i64>>(7)?.unwrap_or(0) != 0,
        ..Default::default()
    })
}

pub const ENTRY_COLS: &str = "f.path, f.name, f.is_dir, f.size, f.mtime, f.ext, l.color, l.star";
pub const ENTRY_FROM: &str = "files f LEFT JOIN labels l ON l.path_lower = f.path_lower";

pub async fn search(State(st): State<St>, Query(q): Query<SearchQuery>) -> ApiResult<Json<Value>> {
    db(&st, move |conn| {
        let started = std::time::Instant::now();
        let mut w = String::from(" WHERE 1=1");
        let mut args: Vec<Sql> = Vec::new();

        let terms = parse_terms(q.q.as_deref().unwrap_or(""));
        let mut first_pos: Option<String> = None;
        for (neg, t) in &terms {
            let t = t.to_lowercase();
            let by_path = t.contains('\\') || t.contains('/');
            let col = if by_path { "f.path_lower" } else { "f.name_lower" };
            w.push_str(&format!(" AND {col} {} LIKE ? ESCAPE '\\'", if *neg { "NOT" } else { "" }));
            args.push(Sql::Text(format!("%{}%", esc_like(&t))));
            if !*neg && !by_path && first_pos.is_none() { first_pos = Some(t); }
        }

        if let Some(exts) = q.ext.as_ref() {
            let list: Vec<String> = exts
                .split(',')
                .map(|s| s.trim().trim_start_matches('.').to_lowercase())
                .filter(|s| !s.is_empty())
                .collect();
            if !list.is_empty() {
                w.push_str(&format!(" AND f.ext IN ({})", vec!["?"; list.len()].join(",")));
                args.extend(list.into_iter().map(Sql::Text));
            }
        }
        match q.kind.as_deref() {
            Some("file") => w.push_str(" AND f.is_dir = 0"),
            Some("dir") => w.push_str(" AND f.is_dir = 1"),
            _ => {}
        }
        if let Some(min) = q.min_size {
            w.push_str(" AND f.size >= ? AND f.is_dir = 0");
            args.push(Sql::Integer(min as i64));
        }
        if let Some(max) = q.max_size {
            w.push_str(" AND f.size <= ? AND f.is_dir = 0");
            args.push(Sql::Integer(max as i64));
        }
        if let Some(days) = q.days.filter(|d| *d > 0) {
            w.push_str(" AND f.mtime >= ?");
            args.push(Sql::Integer(now_secs().saturating_sub(days * 86_400) as i64));
        }
        scope_clause(&q.scope, "f.path_lower", &mut w, &mut args);
        match q.label.as_deref().filter(|s| !s.is_empty()) {
            Some("any") => w.push_str(" AND l.color IS NOT NULL"),
            Some(c) => {
                w.push_str(" AND l.color = ?");
                args.push(Sql::Text(c.to_string()));
            }
            None => {}
        }
        if q.star == Some(1) { w.push_str(" AND l.star = 1"); }

        let (total, total_size): (i64, i64) = conn.query_row(
            &format!("SELECT COUNT(*), COALESCE(SUM(CASE WHEN f.is_dir = 0 THEN f.size ELSE 0 END), 0) FROM {ENTRY_FROM}{w}"),
            params_from_iter(args.clone()),
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;

        let asc = q.dir.as_deref() == Some("asc");
        let mut order_args: Vec<Sql> = Vec::new();
        let sort = q.sort.as_deref().unwrap_or(if first_pos.is_some() { "relevance" } else { "mtime" });
        let order: String = match sort {
            "relevance" if first_pos.is_some() => {
                let t = first_pos.clone().unwrap();
                let e = esc_like(&t);
                order_args.extend([
                    Sql::Text(t.clone()),
                    Sql::Text(format!("{e}.%")),
                    Sql::Text(format!("{e}%")),
                    Sql::Text(format!("% {e}%")),
                    Sql::Text(format!("%-{e}%")),
                    Sql::Text(format!("%\\_{e}%")),
                    Sql::Text(format!("%.{e}%")),
                ]);
                "CASE WHEN f.name_lower = ? OR f.name_lower LIKE ? ESCAPE '\\' THEN 0
                      WHEN f.name_lower LIKE ? ESCAPE '\\' THEN 1
                      WHEN f.name_lower LIKE ? ESCAPE '\\' OR f.name_lower LIKE ? ESCAPE '\\'
                        OR f.name_lower LIKE ? ESCAPE '\\' OR f.name_lower LIKE ? ESCAPE '\\' THEN 2
                      ELSE 3 END, length(f.name_lower), f.mtime DESC".to_string()
            }
            "name" => format!("f.name_lower {0}, f.path_lower ASC", if asc { "ASC" } else { "DESC" }),
            "size" => format!("f.size {0}, f.name_lower ASC", if asc { "ASC" } else { "DESC" }),
            "ext" => format!("f.ext {0}, f.name_lower ASC", if asc { "ASC" } else { "DESC" }),
            "path" => format!("f.path_lower {0}", if asc { "ASC" } else { "DESC" }),
            _ => format!("f.mtime {0}, f.name_lower ASC", if asc { "ASC" } else { "DESC" }),
        };
        args.extend(order_args);

        let limit = q.limit.unwrap_or(1000).clamp(1, 5000);
        let offset = q.offset.unwrap_or(0);
        let mut stmt = conn.prepare(&format!(
            "SELECT {ENTRY_COLS} FROM {ENTRY_FROM}{w} ORDER BY {order} LIMIT {limit} OFFSET {offset}"
        ))?;
        let entries: Vec<Entry> = stmt
            .query_map(params_from_iter(args), row_entry)?
            .filter_map(|r| r.ok())
            .collect();

        Ok(Json(json!({
            "entries": entries,
            "total": total,
            "totalSize": total_size,
            "tookMs": started.elapsed().as_millis() as u64,
        })))
    })
    .await
}

// ---------------------------------------------------------------------------
// Extensions, statistics, roots
// ---------------------------------------------------------------------------

pub async fn extensions(State(st): State<St>, Query(q): Query<ScopeQuery>) -> ApiResult<Json<Value>> {
    db(&st, move |conn| {
        let mut args: Vec<Sql> = Vec::new();
        let mut extra = String::new();
        scope_clause(&q.scope, "path_lower", &mut extra, &mut args);
        let mut stmt = conn.prepare(&format!(
            "SELECT ext, COUNT(*) AS c, COALESCE(SUM(size), 0) AS s FROM files
             WHERE is_dir = 0 AND ext <> ''{extra} GROUP BY ext ORDER BY c DESC, ext ASC"
        ))?;
        let list: Vec<Value> = stmt
            .query_map(params_from_iter(args), |r| {
                Ok(json!({ "ext": r.get::<_, String>(0)?, "count": r.get::<_, i64>(1)?, "size": r.get::<_, i64>(2)? }))
            })?
            .filter_map(|r| r.ok())
            .collect();
        Ok(Json(json!({ "extensions": list })))
    })
    .await
}

pub async fn stats(State(st): State<St>, Query(q): Query<ScopeQuery>) -> ApiResult<Json<Value>> {
    db(&st, move |conn| {
        let mut args: Vec<Sql> = Vec::new();
        let mut extra = String::new();
        scope_clause(&q.scope, "f.path_lower", &mut extra, &mut args);

        let (files, folders, total_size): (i64, i64, i64) = conn.query_row(
            &format!(
                "SELECT COALESCE(SUM(CASE WHEN f.is_dir = 0 THEN 1 ELSE 0 END), 0),
                        COALESCE(SUM(CASE WHEN f.is_dir = 1 THEN 1 ELSE 0 END), 0),
                        COALESCE(SUM(CASE WHEN f.is_dir = 0 THEN f.size ELSE 0 END), 0)
                 FROM files f WHERE 1=1{extra}"
            ),
            params_from_iter(args.clone()),
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;

        let list = |order: &str, limit: u32| -> rusqlite::Result<Vec<Entry>> {
            let mut stmt = conn.prepare(&format!(
                "SELECT {ENTRY_COLS} FROM {ENTRY_FROM} WHERE f.is_dir = 0{extra} ORDER BY {order} LIMIT {limit}"
            ))?;
            let rows = stmt.query_map(params_from_iter(args.clone()), row_entry)?;
            Ok(rows.filter_map(|r| r.ok()).collect())
        };
        let largest = list("f.size DESC", 12)?;
        let recent = list("f.mtime DESC", 12)?;

        // Age buckets: how much of the index was touched recently.
        let now = now_secs() as i64;
        let day = 86_400i64;
        let mut ages = Vec::new();
        for (label, from, to) in [
            ("Last week", now - 7 * day, i64::MAX),
            ("Last month", now - 30 * day, now - 7 * day),
            ("Last year", now - 365 * day, now - 30 * day),
            ("Older", i64::MIN, now - 365 * day),
        ] {
            let mut a = vec![Sql::Integer(from), Sql::Integer(to)];
            a.extend(args.clone());
            let (c, s): (i64, i64) = conn.query_row(
                &format!(
                    "SELECT COUNT(*), COALESCE(SUM(f.size), 0) FROM files f
                     WHERE f.is_dir = 0 AND f.mtime >= ? AND f.mtime < ?{extra}"
                ),
                params_from_iter(a),
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            ages.push(json!({ "label": label, "count": c, "size": s }));
        }

        Ok(Json(json!({
            "files": files, "folders": folders, "totalSize": total_size,
            "largest": largest, "recent": recent, "ages": ages,
        })))
    })
    .await
}

pub async fn roots(State(st): State<St>) -> ApiResult<Json<Value>> {
    db(&st, |conn| {
        let mut stmt = conn.prepare("SELECT path, path_lower, indexed_at FROM roots ORDER BY path_lower ASC")?;
        let rows: Vec<(String, String, i64)> = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
            .filter_map(|r| r.ok())
            .collect();
        let mut list = Vec::new();
        for (path, key, at) in rows {
            let (lo, hi) = prefix_range(&key);
            let (count, size): (i64, i64) = conn.query_row(
                "SELECT COUNT(*), COALESCE(SUM(size), 0) FROM files WHERE is_dir = 0 AND path_lower >= ?1 AND path_lower < ?2",
                params![lo, hi],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            list.push(json!({ "path": path, "indexedAt": at, "fileCount": count, "totalSize": size }));
        }
        Ok(Json(json!({ "roots": list })))
    })
    .await
}

// ---------------------------------------------------------------------------
// Keeping the index (and labels) in sync with changes made through the app
// ---------------------------------------------------------------------------

/// True when `path` lives below an indexed root.
pub fn is_indexed(conn: &Connection, path: &str) -> bool {
    let key = with_sep(&key_of(path));
    conn.query_row("SELECT EXISTS(SELECT 1 FROM roots WHERE instr(?1, path_lower) = 1)", params![key], |r| r.get::<_, i64>(0))
        .unwrap_or(0)
        == 1
}

pub fn patch_delete(conn: &Connection, path: &str) {
    let k = key_of(path);
    let (lo, hi) = prefix_range(&with_sep(&k));
    for table in ["files", "labels"] {
        let _ = conn.execute(
            &format!("DELETE FROM {table} WHERE path_lower = ?1 OR (path_lower >= ?2 AND path_lower < ?3)"),
            params![k, lo, hi],
        );
    }
}

pub fn patch_move(conn: &Connection, from: &str, to: &str) {
    let (fk, tk) = (key_of(from), key_of(to));
    if fk == tk && from == to { return; }
    // A moved item replaces whatever was at the destination.
    if fk != tk { patch_delete_exact_tree(conn, &tk); }
    let (lo, hi) = prefix_range(&with_sep(&fk));
    let from_sep_len = with_sep(from).chars().count() as i64;
    let fk_sep_len = with_sep(&fk).chars().count() as i64;
    let fk_len = fk.chars().count() as i64;
    let to_sep = with_sep(to);
    let tk_sep = with_sep(&tk);
    let new_name = file_name_of(to);
    let new_parent = parent_of(to).map(|p| key_of(&p)).unwrap_or_default();

    for table in ["files", "labels"] {
        // descendants
        let _ = conn.execute(
            &format!(
                "UPDATE {table} SET path = ?1 || substr(path, ?2 + 1),
                    path_lower = ?3 || substr(path_lower, ?4 + 1),
                    parent_lower = ?5 || substr(parent_lower, ?6 + 1)
                 WHERE path_lower >= ?7 AND path_lower < ?8"
            ),
            params![to_sep, from_sep_len, tk_sep, fk_sep_len, tk, fk_len, lo, hi],
        );
        // the item itself
        let _ = conn.execute(
            &format!("UPDATE {table} SET path = ?1, path_lower = ?2, parent_lower = ?3 WHERE path_lower = ?4"),
            params![to, tk, new_parent, fk],
        );
    }
    let ext = if Path::new(to).is_dir() { String::new() } else { ext_of(to) };
    let _ = conn.execute(
        "UPDATE files SET name = ?1, name_lower = ?2, ext = ?3 WHERE path_lower = ?4",
        params![new_name, new_name.to_lowercase(), ext, tk],
    );
}

fn patch_delete_exact_tree(conn: &Connection, key: &str) {
    let (lo, hi) = prefix_range(&with_sep(key));
    for table in ["files", "labels"] {
        let _ = conn.execute(
            &format!("DELETE FROM {table} WHERE path_lower = ?1 OR (path_lower >= ?2 AND path_lower < ?3)"),
            params![key, lo, hi],
        );
    }
}

/// Add (or refresh) `path` and everything below it, when it lives in an indexed root.
pub fn patch_upsert_tree(conn: &Connection, path: &Path) {
    let disp = display_path(path);
    if !is_indexed(conn, &disp) { return; }
    let _ = conn.execute_batch("BEGIN");
    if let Ok(mut up) = conn.prepare_cached(UPSERT_SQL) {
        for item in WalkDir::new(path).follow_links(false).into_iter().filter_map(|e| e.ok()) {
            let md = match item.metadata() { Ok(m) => m, Err(_) => continue };
            let is_dir = item.file_type().is_dir();
            let p = display_path(item.path());
            let name = item.file_name().to_string_lossy().to_string();
            let parent = parent_of(&p).unwrap_or_default();
            let _ = up.execute(params![
                p,
                key_of(&p),
                key_of(&parent),
                name,
                name.to_lowercase(),
                if is_dir { String::new() } else { ext_of(&p) },
                is_dir as i64,
                if is_dir { 0 } else { md.len() as i64 },
                mtime_secs(&md) as i64,
                0i64
            ]);
        }
    }
    let _ = conn.execute_batch("COMMIT");
}
