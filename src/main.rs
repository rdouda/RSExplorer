use axum::{
    body::Body,
    extract::{Query, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Json, Response},
    routing::{get, post},
    Router,
};
use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
use rusqlite::{params, params_from_iter, types::Value as SqlValue, Connection};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value as JsonValue};
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{io::{AsyncReadExt, AsyncSeekExt}, net::TcpListener};
use tokio_util::io::ReaderStream;
use tower_http::services::{ServeDir, ServeFile};
use walkdir::{DirEntry, WalkDir};

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

struct AppState {
    db: Mutex<Connection>,
    db_path: PathBuf,
    idx: IndexShared,
}

struct IndexShared {
    running: AtomicBool,
    scanned: AtomicU64,
    added: AtomicU64,
    started_at: AtomicU64,
    finished_at: AtomicU64,
    root: Mutex<String>,
    current: Mutex<String>,
    error: Mutex<Option<String>>,
}

impl IndexShared {
    fn new() -> Self {
        Self {
            running: AtomicBool::new(false),
            scanned: AtomicU64::new(0),
            added: AtomicU64::new(0),
            started_at: AtomicU64::new(0),
            finished_at: AtomicU64::new(0),
            root: Mutex::new(String::new()),
            current: Mutex::new(String::new()),
            error: Mutex::new(None),
        }
    }
}

struct ApiError(StatusCode, String);

impl ApiError {
    fn bad(msg: impl Into<String>) -> Self { Self(StatusCode::BAD_REQUEST, msg.into()) }
    fn not_found(msg: impl Into<String>) -> Self { Self(StatusCode::NOT_FOUND, msg.into()) }
    fn internal(msg: impl Into<String>) -> Self { Self(StatusCode::INTERNAL_SERVER_ERROR, msg.into()) }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.0, Json(json!({ "error": self.1 }))).into_response()
    }
}

impl From<rusqlite::Error> for ApiError {
    fn from(e: rusqlite::Error) -> Self { Self::internal(format!("database error: {e}")) }
}

impl From<std::io::Error> for ApiError {
    fn from(e: std::io::Error) -> Self { Self::internal(format!("io error: {e}")) }
}

// ---------------------------------------------------------------------------
// Models
// ---------------------------------------------------------------------------

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Entry {
    name: String,
    path: String,
    is_dir: bool,
    size: u64,
    mtime: u64,
    ext: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BrowseQuery { path: Option<String> }

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BrowseResponse {
    path: String,
    name: String,
    parent: Option<String>,
    indexed: bool,
    entries: Vec<Entry>,
    folders: usize,
    files: usize,
    total_size: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SearchQuery {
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
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SearchResponse {
    entries: Vec<Entry>,
    total: i64,
    total_size: i64,
    took_ms: u128,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ScopeQuery { scope: Option<String> }

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FileQuery { path: String, download: Option<u8> }

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PathReq { path: String }

// ---------------------------------------------------------------------------
// Path helpers
// ---------------------------------------------------------------------------

fn display_path(p: &Path) -> String {
    let s = p.to_string_lossy().to_string();
    if s.len() > 3 && (s.ends_with('\\') || s.ends_with('/')) {
        s.trim_end_matches(['\\', '/']).to_string()
    } else {
        s
    }
}

fn key_of(p: &str) -> String { p.to_lowercase() }

fn with_sep(key: &str) -> String {
    if key.ends_with('\\') || key.ends_with('/') { key.to_string() }
    else { format!("{key}\\") }
}

fn parent_of(p: &str) -> Option<String> {
    Path::new(p).parent().map(display_path)
}

fn file_name_of(p: &str) -> String {
    Path::new(p)
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| p.to_string())
}

fn ext_of(p: &str) -> String {
    Path::new(p)
        .extension()
        .map(|s| s.to_string_lossy().to_lowercase())
        .unwrap_or_default()
}

fn now_secs() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

fn mtime_secs(md: &std::fs::Metadata) -> u64 {
    md.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn esc_like(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 8);
    for c in s.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            '%' => out.push_str("\\%"),
            '_' => out.push_str("\\_"),
            c => out.push(c),
        }
    }
    out
}

// ---------------------------------------------------------------------------
// Database
// ---------------------------------------------------------------------------

fn open_db(path: &Path) -> rusqlite::Result<Connection> {
    let conn = Connection::open(path)?;
    conn.busy_timeout(Duration::from_secs(10))?;
    conn.execute_batch("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;")?;
    Ok(conn)
}

fn init_db(conn: &Connection) -> rusqlite::Result<()> {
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
            mtime        INTEGER NOT NULL DEFAULT 0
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
        "#,
    )
}

fn init_state() -> rusqlite::Result<AppState> {
    let db_path = db_location();
    if let Some(dir) = db_path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let conn = open_db(&db_path)?;
    init_db(&conn)?;
    Ok(AppState {
        db: Mutex::new(conn),
        db_path,
        idx: IndexShared::new(),
    })
}

fn db_location() -> PathBuf {
    if let Some(base) = std::env::var_os("LOCALAPPDATA") {
        return PathBuf::from(base).join("file-explorer").join("index.db");
    }
    if let Some(base) = std::env::var_os("XDG_DATA_HOME") {
        return PathBuf::from(base).join("file-explorer").join("index.db");
    }
    PathBuf::from(".file-explorer-data").join("index.db")
}

// ---------------------------------------------------------------------------
// Indexing
// ---------------------------------------------------------------------------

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

fn should_skip(e: &DirEntry) -> bool {
    if !e.file_type().is_dir() { return false; }
    if is_reparse_point(e) { return true; }
    let name = e.file_name().to_string_lossy().to_lowercase();
    matches!(
        name.as_str(),
        "$recycle.bin" | "system volume information" | "$windows.~bt" | "$windows.~ws"
    )
}

fn index_root(state: &AppState, root: &Path) -> Result<(), String> {
    let conn = open_db(&state.db_path).map_err(|e| e.to_string())?;
    let root_display = display_path(root);
    let root_key = with_sep(&key_of(&root_display));

    conn.execute(
        "DELETE FROM files WHERE instr(path_lower, ?1) = 1",
        params![root_key],
    )
    .map_err(|e| e.to_string())?;

    let mut tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    let mut scanned: u64 = 0;
    let mut added: u64 = 0;
    let mut total_size: u64 = 0;

    let walker = WalkDir::new(root)
        .min_depth(1)
        .follow_links(false)
        .into_iter()
        .filter_entry(|e| !should_skip(e));

    for item in walker.filter_map(|e| e.ok()) {
        let md = match item.metadata() {
            Ok(m) => m,
            Err(_) => continue,
        };
        scanned += 1;

        let is_dir = item.file_type().is_dir();
        let path = display_path(item.path());
        let name = item.file_name().to_string_lossy().to_string();
        let parent = parent_of(&path).unwrap_or_else(|| root_display.clone());
        let ext = if is_dir { String::new() } else { ext_of(&path) };
        let size = if is_dir { 0 } else { md.len() };
        let mtime = mtime_secs(&md);

        if !is_dir {
            added += 1;
            total_size += size;
        }

        tx.execute(
            "INSERT INTO files (path, path_lower, parent_lower, name, name_lower, ext, is_dir, size, mtime)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
             ON CONFLICT(path_lower) DO UPDATE SET
                path = excluded.path,
                parent_lower = excluded.parent_lower,
                name = excluded.name,
                name_lower = excluded.name_lower,
                ext = excluded.ext,
                is_dir = excluded.is_dir,
                size = excluded.size,
                mtime = excluded.mtime",
            params![
                path,
                key_of(&path),
                key_of(&parent),
                name,
                name.to_lowercase(),
                ext,
                if is_dir { 1 } else { 0 },
                size as i64,
                mtime as i64
            ],
        )
        .map_err(|e| e.to_string())?;

        if scanned % 256 == 0 {
            state.idx.scanned.store(scanned, Ordering::SeqCst);
            state.idx.added.store(added, Ordering::SeqCst);
            if let Ok(mut cur) = state.idx.current.lock() {
                *cur = parent.clone();
            }
        }
        if scanned % 4000 == 0 {
            tx.commit().map_err(|e| e.to_string())?;
            tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
        }
    }

    if !root_display.is_empty() {
        conn.execute(
            "INSERT INTO roots (path, path_lower, indexed_at, file_count, total_size)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(path_lower) DO UPDATE SET
                path = excluded.path,
                indexed_at = excluded.indexed_at,
                file_count = excluded.file_count,
                total_size = excluded.total_size",
            params![
                root_display,
                root_key,
                now_secs() as i64,
                added as i64,
                total_size as i64
            ],
        )
        .map_err(|e| e.to_string())?;
    }
    tx.commit().map_err(|e| e.to_string())?;

    state.idx.scanned.store(scanned, Ordering::SeqCst);
    state.idx.added.store(added, Ordering::SeqCst);
    if let Ok(mut cur) = state.idx.current.lock() {
        *cur = root_display;
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

async fn places() -> Result<Json<JsonValue>, ApiError> {
    let disks = sysinfo::Disks::new_with_refreshed_list();
    let mut drives = Vec::new();
    let mut seen = HashSet::new();
    for d in disks.list() {
        let mount = d.mount_point().to_string_lossy().to_string();
        if mount.is_empty() || !seen.insert(mount.clone()) { continue; }
        let total = d.total_space();
        if total == 0 { continue; }
        let name = d.name().to_string_lossy().to_string();
        drives.push(json!({
            "name": if name.is_empty() { mount.clone() } else { name },
            "mount": mount,
            "fs": d.file_system().to_string_lossy(),
            "kind": format!("{:?}", d.kind()),
            "total": total,
            "free": d.available_space(),
        }));
    }
    drives.sort_by(|a, b| a["mount"].as_str().cmp(&b["mount"].as_str()));

    let mut quick = Vec::new();
    if let Some(home) = home_dir() {
        let candidates = [
            ("Home", ""),
            ("Desktop", "Desktop"),
            ("Documents", "Documents"),
            ("Downloads", "Downloads"),
            ("Pictures", "Pictures"),
            ("Music", "Music"),
            ("Videos", "Videos"),
        ];
        for (name, sub) in candidates {
            let p = if sub.is_empty() { home.clone() } else { home.join(sub) };
            if p.exists() {
                quick.push(json!({"name": name, "path": display_path(&p)}));
            }
        }
    }
    Ok(Json(json!({"drives": drives, "places": quick})))
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
}

async fn browse(
    State(state): State<Arc<AppState>>,
    Query(q): Query<BrowseQuery>,
) -> Result<Json<BrowseResponse>, ApiError> {
    let raw = q.path.unwrap_or_default();
    if raw.trim().is_empty() {
        return Err(ApiError::bad("path is required"));
    }
    let p = PathBuf::from(raw.trim());
    let disp = display_path(&p);
    if disp.is_empty() {
        return Err(ApiError::bad("path is required"));
    }
    let key = key_of(&disp);

    let db = state.db.lock().unwrap();
    let indexed: bool = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM roots WHERE instr(?1, path_lower) = 1)",
            params![with_sep(&key)],
            |r| r.get::<_, i64>(0),
        )
        .unwrap_or(0)
        == 1;

    drop(db);

    // Directories are always read live so external changes show up on refresh.
    // The SQLite index is used for search, extensions and statistics.
    let mut entries: Vec<Entry> = Vec::new();
    let rd = std::fs::read_dir(&p)
        .map_err(|e| ApiError::not_found(format!("Cannot open folder: {e}")))?;
    for item in rd.flatten() {
        let md = match item.metadata() { Ok(m) => m, Err(_) => continue };
        let path = display_path(&item.path());
        let is_dir = md.is_dir();
        entries.push(Entry {
            name: item.file_name().to_string_lossy().to_string(),
            ext: if is_dir { String::new() } else { ext_of(&path) },
            path,
            is_dir,
            size: if is_dir { 0 } else { md.len() },
            mtime: mtime_secs(&md),
        });
    }
    entries.sort_by(|a, b| {
        b.is_dir.cmp(&a.is_dir).then_with(|| {
            a.name.to_lowercase().cmp(&b.name.to_lowercase())
        })
    });

    let folders = entries.iter().filter(|e| e.is_dir).count();
    let files = entries.iter().filter(|e| !e.is_dir).count();
    let total_size = entries.iter().filter(|e| !e.is_dir).map(|e| e.size).sum();

    Ok(Json(BrowseResponse {
        name: file_name_of(&disp),
        parent: parent_of(&disp),
        path: disp,
        indexed,
        entries,
        folders,
        files,
        total_size,
    }))
}

async fn search(
    State(state): State<Arc<AppState>>,
    Query(q): Query<SearchQuery>,
) -> Result<Json<SearchResponse>, ApiError> {
    let started = std::time::Instant::now();
    let db = state.db.lock().unwrap();

    let mut where_sql = String::from(" WHERE 1=1");
    let mut args: Vec<SqlValue> = Vec::new();

    if let Some(term) = q.q.as_ref().map(|s| s.trim().to_lowercase()).filter(|s| !s.is_empty()) {
        where_sql.push_str(" AND name_lower LIKE ? ESCAPE '\\'");
        args.push(SqlValue::Text(format!("%{}%", esc_like(&term))));
    }

    if let Some(exts) = q.ext.as_ref() {
        let list: Vec<String> = exts
            .split(',')
            .map(|s| s.trim().trim_start_matches('.').to_lowercase())
            .filter(|s| !s.is_empty())
            .collect();
        if !list.is_empty() {
            let placeholders = vec!["?"; list.len()].join(",");
            where_sql.push_str(&format!(" AND ext IN ({placeholders})"));
            for e in list { args.push(SqlValue::Text(e)); }
        }
    }

    match q.kind.as_deref() {
        Some("file") => where_sql.push_str(" AND is_dir = 0"),
        Some("dir") => where_sql.push_str(" AND is_dir = 1"),
        _ => {}
    }
    if let Some(min) = q.min_size {
        where_sql.push_str(" AND size >= ? AND is_dir = 0");
        args.push(SqlValue::Integer(min as i64));
    }
    if let Some(max) = q.max_size {
        where_sql.push_str(" AND size <= ? AND size > 0");
        args.push(SqlValue::Integer(max as i64));
    }
    if let Some(days) = q.days.filter(|d| *d > 0) {
        where_sql.push_str(" AND mtime >= ?");
        args.push(SqlValue::Integer(now_secs().saturating_sub(days * 86_400) as i64));
    }
    if let Some(scope) = q.scope.as_ref().map(|s| s.trim()).filter(|s| !s.is_empty()) {
        where_sql.push_str(" AND instr(path_lower, ?) = 1");
        args.push(SqlValue::Text(with_sep(&key_of(scope))));
    }

    let (total, total_size): (i64, i64) = db.query_row(
        &format!(
            "SELECT COUNT(*), COALESCE(SUM(CASE WHEN is_dir = 0 THEN size ELSE 0 END), 0) FROM files{where_sql}"
        ),
        params_from_iter(args.clone()),
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;

    let sort = q.sort.as_deref().unwrap_or("mtime");
    let dir = q.dir.as_deref().unwrap_or("desc");
    let order = match (sort, dir) {
        ("name", "desc") => "name_lower DESC, path_lower ASC",
        ("name", _) => "name_lower ASC, path_lower ASC",
        ("size", "asc") => "size ASC, name_lower ASC",
        ("size", _) => "size DESC, name_lower ASC",
        ("mtime", "asc") => "mtime ASC, name_lower ASC",
        ("mtime", _) => "mtime DESC, name_lower ASC",
        ("ext", "desc") => "ext DESC, name_lower ASC",
        ("ext", _) => "ext ASC, name_lower ASC",
        ("path", "desc") => "path_lower DESC",
        ("path", _) => "path_lower ASC",
        _ => "name_lower ASC",
    };
    let limit = q.limit.unwrap_or(500).clamp(1, 2000);

    let mut stmt = db.prepare(&format!(
        "SELECT path, name, is_dir, size, mtime, ext FROM files{where_sql} ORDER BY {order} LIMIT {limit}"
    ))?;
    let rows = stmt.query_map(params_from_iter(args), |r| {
        Ok(Entry {
            path: r.get(0)?,
            name: r.get(1)?,
            is_dir: r.get::<_, i64>(2)? != 0,
            size: r.get::<_, i64>(3)? as u64,
            mtime: r.get::<_, i64>(4)? as u64,
            ext: r.get(5)?,
        })
    })?;
    let entries: Vec<Entry> = rows.filter_map(|r| r.ok()).collect();

    Ok(Json(SearchResponse {
        entries,
        total,
        total_size,
        took_ms: started.elapsed().as_millis(),
    }))
}

async fn extensions(
    State(state): State<Arc<AppState>>,
    Query(q): Query<ScopeQuery>,
) -> Result<Json<JsonValue>, ApiError> {
    let db = state.db.lock().unwrap();
    let mut args: Vec<SqlValue> = Vec::new();
    let mut extra = "";
    if let Some(scope) = q.scope.as_ref().map(|s| s.trim()).filter(|s| !s.is_empty()) {
        extra = " AND instr(path_lower, ?) = 1";
        args.push(SqlValue::Text(with_sep(&key_of(scope))));
    }
    let mut stmt = db.prepare(&format!(
        "SELECT ext, COUNT(*) AS c, COALESCE(SUM(size), 0) AS s FROM files
         WHERE is_dir = 0 AND ext <> ''{extra} GROUP BY ext ORDER BY c DESC, ext ASC"
    ))?;
    let rows = stmt.query_map(params_from_iter(args), |r| {
        Ok(json!({
            "ext": r.get::<_, String>(0)?,
            "count": r.get::<_, i64>(1)?,
            "size": r.get::<_, i64>(2)?,
        }))
    })?;
    let list: Vec<JsonValue> = rows.filter_map(|r| r.ok()).collect();
    Ok(Json(json!({ "extensions": list })))
}

async fn stats(
    State(state): State<Arc<AppState>>,
    Query(q): Query<ScopeQuery>,
) -> Result<Json<JsonValue>, ApiError> {
    let db = state.db.lock().unwrap();
    let mut args: Vec<SqlValue> = Vec::new();
    let mut extra = "";
    if let Some(scope) = q.scope.as_ref().map(|s| s.trim()).filter(|s| !s.is_empty()) {
        extra = " AND instr(path_lower, ?) = 1";
        args.push(SqlValue::Text(with_sep(&key_of(scope))));
    }

    let files: i64 = db.query_row(
        &format!("SELECT COUNT(*) FROM files WHERE is_dir = 0{extra}"),
        params_from_iter(args.clone()),
        |r| r.get(0),
    )?;
    let folders: i64 = db.query_row(
        &format!("SELECT COUNT(*) FROM files WHERE is_dir = 1{extra}"),
        params_from_iter(args.clone()),
        |r| r.get(0),
    )?;
    let total_size: i64 = db.query_row(
        &format!("SELECT COALESCE(SUM(size), 0) FROM files WHERE is_dir = 0{extra}"),
        params_from_iter(args.clone()),
        |r| r.get(0),
    )?;

    let mut ext_stmt = db.prepare(&format!(
        "SELECT ext, COUNT(*) AS c, COALESCE(SUM(size), 0) AS s FROM files
         WHERE is_dir = 0 AND ext <> ''{extra} GROUP BY ext ORDER BY c DESC, ext ASC LIMIT 16"
    ))?;
    let ext_rows = ext_stmt.query_map(params_from_iter(args.clone()), |r| {
        Ok(json!({
            "ext": r.get::<_, String>(0)?,
            "count": r.get::<_, i64>(1)?,
            "size": r.get::<_, i64>(2)?,
        }))
    })?;
    let extensions: Vec<JsonValue> = ext_rows.filter_map(|r| r.ok()).collect();

    let mut big_stmt = db.prepare(&format!(
        "SELECT path, name, is_dir, size, mtime, ext FROM files
         WHERE is_dir = 0{extra} ORDER BY size DESC LIMIT 8"
    ))?;
    let rows = big_stmt.query_map(params_from_iter(args.clone()), |r| {
        Ok(Entry {
            path: r.get(0)?,
            name: r.get(1)?,
            is_dir: r.get::<_, i64>(2)? != 0,
            size: r.get::<_, i64>(3)? as u64,
            mtime: r.get::<_, i64>(4)? as u64,
            ext: r.get(5)?,
        })
    })?;
    let largest: Vec<Entry> = rows.filter_map(|r| r.ok()).collect();

    let mut recent_stmt = db.prepare(&format!(
        "SELECT path, name, is_dir, size, mtime, ext FROM files
         WHERE is_dir = 0{extra} ORDER BY mtime DESC LIMIT 8"
    ))?;
    let rows = recent_stmt.query_map(params_from_iter(args), |r| {
        Ok(Entry {
            path: r.get(0)?,
            name: r.get(1)?,
            is_dir: r.get::<_, i64>(2)? != 0,
            size: r.get::<_, i64>(3)? as u64,
            mtime: r.get::<_, i64>(4)? as u64,
            ext: r.get(5)?,
        })
    })?;
    let recent: Vec<Entry> = rows.filter_map(|r| r.ok()).collect();

    Ok(Json(json!({
        "files": files,
        "folders": folders,
        "totalSize": total_size,
        "extensions": extensions,
        "largest": largest,
        "recent": recent,
    })))
}

async fn roots(State(state): State<Arc<AppState>>) -> Result<Json<JsonValue>, ApiError> {
    let db = state.db.lock().unwrap();
    let mut stmt = db.prepare(
        "SELECT path, indexed_at, file_count, total_size FROM roots ORDER BY path_lower ASC",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok(json!({
            "path": r.get::<_, String>(0)?,
            "indexedAt": r.get::<_, i64>(1)?,
            "fileCount": r.get::<_, i64>(2)?,
            "totalSize": r.get::<_, i64>(3)?,
        }))
    })?;
    let list: Vec<JsonValue> = rows.filter_map(|r| r.ok()).collect();
    Ok(Json(json!({ "roots": list })))
}

async fn start_index(
    State(state): State<Arc<AppState>>,
    Json(req): Json<PathReq>,
) -> Result<Json<JsonValue>, ApiError> {
    if state.idx.running.load(Ordering::SeqCst) {
        return Err(ApiError(StatusCode::CONFLICT, "An index job is already running".into()));
    }
    let root = PathBuf::from(req.path.trim());
    if !root.is_dir() {
        return Err(ApiError::bad("Folder does not exist"));
    }
    let display = display_path(&root);

    state.idx.running.store(true, Ordering::SeqCst);
    state.idx.scanned.store(0, Ordering::SeqCst);
    state.idx.added.store(0, Ordering::SeqCst);
    state.idx.started_at.store(now_secs(), Ordering::SeqCst);
    state.idx.finished_at.store(0, Ordering::SeqCst);
    *state.idx.root.lock().unwrap() = display.clone();
    *state.idx.current.lock().unwrap() = display.clone();
    *state.idx.error.lock().unwrap() = None;

    let state2 = state.clone();
    tokio::task::spawn_blocking(move || {
        let result = index_root(&state2, &root);
        if let Err(e) = result {
            *state2.idx.error.lock().unwrap() = Some(e);
        }
        state2.idx.running.store(false, Ordering::SeqCst);
        state2.idx.finished_at.store(now_secs(), Ordering::SeqCst);
    });

    Ok(Json(json!({"ok": true, "root": display})))
}

async fn index_status(State(state): State<Arc<AppState>>) -> Json<JsonValue> {
    let error = state.idx.error.lock().unwrap().clone();
    Json(json!({
        "running": state.idx.running.load(Ordering::SeqCst),
        "root": state.idx.root.lock().unwrap().clone(),
        "current": state.idx.current.lock().unwrap().clone(),
        "scanned": state.idx.scanned.load(Ordering::SeqCst),
        "added": state.idx.added.load(Ordering::SeqCst),
        "error": error,
        "startedAt": state.idx.started_at.load(Ordering::SeqCst),
        "finishedAt": state.idx.finished_at.load(Ordering::SeqCst),
    }))
}

async fn remove_root(
    State(state): State<Arc<AppState>>,
    Json(req): Json<PathReq>,
) -> Result<Json<JsonValue>, ApiError> {
    if state.idx.running.load(Ordering::SeqCst) {
        return Err(ApiError(StatusCode::CONFLICT, "Wait for the running index job to finish".into()));
    }
    let key = with_sep(&key_of(req.path.trim()));
    let db = state.db.lock().unwrap();
    db.execute("DELETE FROM files WHERE instr(path_lower, ?1) = 1", params![key])?;
    db.execute("DELETE FROM roots WHERE path_lower = ?1", params![key])?;
    Ok(Json(json!({"ok": true})))
}

async fn file_meta(Query(q): Query<FileQuery>) -> Result<Json<JsonValue>, ApiError> {
    let path = PathBuf::from(&q.path);
    let md = tokio::fs::metadata(&path)
        .await
        .map_err(|e| ApiError::not_found(format!("File not found: {e}")))?;
    let ext = if md.is_dir() { String::new() } else { ext_of(&q.path) };
    let mime = if md.is_dir() {
        String::new()
    } else {
        mime_guess::from_path(&path).first_or_octet_stream().to_string()
    };
    Ok(Json(json!({
        "name": file_name_of(&q.path),
        "path": display_path(&path),
        "parent": parent_of(&q.path),
        "isDir": md.is_dir(),
        "size": if md.is_dir() { 0 } else { md.len() },
        "mtime": mtime_secs(&md),
        "ext": ext,
        "mime": mime,
    })))
}

async fn file_text(Query(q): Query<FileQuery>) -> Result<Json<JsonValue>, ApiError> {
    const MAX_TEXT: u64 = 2 * 1024 * 1024;
    let path = PathBuf::from(&q.path);
    let md = tokio::fs::metadata(&path)
        .await
        .map_err(|e| ApiError::not_found(format!("File not found: {e}")))?;
    if md.is_dir() {
        return Err(ApiError::bad("Path is a folder"));
    }
    let take_n = md.len().min(MAX_TEXT);
    let file = tokio::fs::File::open(&path).await?;
    let mut buf = Vec::with_capacity(take_n as usize);
    file.take(take_n).read_to_end(&mut buf).await?;
    let is_text = !buf.iter().take(8192).any(|b| *b == 0);
    let content = if is_text { String::from_utf8_lossy(&buf).to_string() } else { String::new() };
    Ok(Json(json!({
        "isText": is_text,
        "content": content,
        "size": md.len(),
        "truncated": md.len() > MAX_TEXT,
    })))
}

async fn file_raw(Query(q): Query<FileQuery>, headers: HeaderMap) -> Response {
    let path = PathBuf::from(&q.path);
    let md = match tokio::fs::metadata(&path).await {
        Ok(m) => m,
        Err(_) => return (StatusCode::NOT_FOUND, "file not found").into_response(),
    };
    if md.is_dir() {
        return (StatusCode::BAD_REQUEST, "path is a folder").into_response();
    }
    let size = md.len();
    let mime = mime_guess::from_path(&path).first_or_octet_stream().to_string();
    let fname = path.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
    let encoded = utf8_percent_encode(&fname, NON_ALPHANUMERIC).to_string();
    let disposition = if q.download.unwrap_or(0) == 1 { "attachment" } else { "inline" };

    let mut file = match tokio::fs::File::open(&path).await {
        Ok(f) => f,
        Err(_) => return (StatusCode::NOT_FOUND, "file not found").into_response(),
    };

    let range = headers
        .get(header::RANGE)
        .and_then(|h| h.to_str().ok())
        .and_then(|h| {
            let h = h.strip_prefix("bytes=")?;
            let (a, b) = h.split_once('-')?;
            let start: u64 = a.trim().parse().ok()?;
            let end: u64 = if b.trim().is_empty() {
                size.saturating_sub(1)
            } else {
                b.trim().parse().ok()?
            };
            if start > end || start >= size { return None; }
            Some((start, end.min(size.saturating_sub(1))))
        });

    if let Some((start, end)) = range {
        let len = end - start + 1;
        if file.seek(std::io::SeekFrom::Start(start)).await.is_err() {
            return (StatusCode::INTERNAL_SERVER_ERROR, "seek failed").into_response();
        }
        let stream = ReaderStream::new(file.take(len));
        let mut builder = Response::builder()
            .status(StatusCode::PARTIAL_CONTENT)
            .header(header::CONTENT_TYPE, mime)
            .header(header::ACCEPT_RANGES, "bytes")
            .header(header::CONTENT_LENGTH, len)
            .header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{size}"));
        if let Ok(hv) = HeaderValue::from_str(&format!("{disposition}; filename*=UTF-8''{encoded}")) {
            builder = builder.header(header::CONTENT_DISPOSITION, hv);
        }
        return builder.body(Body::from_stream(stream)).unwrap_or_else(|_| {
            (StatusCode::INTERNAL_SERVER_ERROR, "response failed").into_response()
        });
    }

    let stream = ReaderStream::new(file);
    let mut builder = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, mime)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_LENGTH, size);
    if let Ok(hv) = HeaderValue::from_str(&format!("{disposition}; filename*=UTF-8''{encoded}")) {
        builder = builder.header(header::CONTENT_DISPOSITION, hv);
    }
    match builder.body(Body::from_stream(stream)) {
        Ok(r) => r,
        Err(_) => (StatusCode::INTERNAL_SERVER_ERROR, "response failed").into_response(),
    }
}

// ---------------------------------------------------------------------------
// OS integration
// ---------------------------------------------------------------------------

fn open_in_os(path: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        std::process::Command::new("cmd")
            .args(["/C", "start", ""])
            .arg(path)
            .spawn()?;
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open").arg(path).spawn()?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open").arg(path).spawn()?;
    }
    Ok(())
}

fn reveal_in_os(path: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        std::process::Command::new("explorer")
            .arg(format!("/select,{}", display_path(path)))
            .spawn()?;
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open").args(["-R"]).arg(path).spawn()?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let parent = path.parent().unwrap_or(path);
        std::process::Command::new("xdg-open").arg(parent).spawn()?;
    }
    Ok(())
}

async fn open_path(Json(req): Json<PathReq>) -> Result<Json<JsonValue>, ApiError> {
    let p = PathBuf::from(req.path.trim());
    if !p.exists() {
        return Err(ApiError::not_found("Path does not exist"));
    }
    open_in_os(&p).map_err(|e| ApiError::internal(format!("Could not open: {e}")))?;
    Ok(Json(json!({"ok": true})))
}

async fn reveal_path(Json(req): Json<PathReq>) -> Result<Json<JsonValue>, ApiError> {
    let p = PathBuf::from(req.path.trim());
    if !p.exists() {
        return Err(ApiError::not_found("Path does not exist"));
    }
    reveal_in_os(&p).map_err(|e| ApiError::internal(format!("Could not reveal: {e}")))?;
    Ok(Json(json!({"ok": true})))
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

#[tokio::main]
async fn main() {
    let state = match init_state() {
        Ok(s) => Arc::new(s),
        Err(e) => {
            eprintln!("Failed to open index database: {e}");
            std::process::exit(1);
        }
    };

    let api = Router::new()
        .route("/places", get(places))
        .route("/browse", get(browse))
        .route("/search", get(search))
        .route("/stats", get(stats))
        .route("/extensions", get(extensions))
        .route("/roots", get(roots))
        .route("/index", post(start_index))
        .route("/index/status", get(index_status))
        .route("/index/remove", post(remove_root))
        .route("/file/meta", get(file_meta))
        .route("/file/text", get(file_text))
        .route("/file/raw", get(file_raw))
        .route("/open", post(open_path))
        .route("/reveal", post(reveal_path))
        .with_state(state);

    let static_dir = if Path::new("static/index.html").exists() {
        PathBuf::from("static")
    } else {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("static")
    };
    let fallback = ServeDir::new(&static_dir).fallback(ServeFile::new(static_dir.join("index.html")));

    let app = Router::new().nest("/api", api).fallback_service(fallback);

    let port = std::env::var("PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(8787u16);
    let addr = format!("127.0.0.1:{port}");
    let listener = TcpListener::bind(&addr).await.expect("failed to bind address");
    println!("File Explorer running at http://{addr}");
    axum::serve(listener, app).await.unwrap();
}
