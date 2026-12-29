//! Shared state, error type, path helpers and the background job registry.

use axum::{
    http::StatusCode,
    response::{IntoResponse, Json, Response},
};
use rusqlite::Connection;
use serde::Serialize;
use serde_json::{json, Value};
use std::{
    fs::Metadata,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, AtomicU8, Ordering},
        Arc, Mutex,
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};

pub const SEP: char = std::path::MAIN_SEPARATOR;

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

pub struct ApiError(pub StatusCode, pub String);

impl ApiError {
    pub fn bad(msg: impl Into<String>) -> Self { Self(StatusCode::BAD_REQUEST, msg.into()) }
    pub fn not_found(msg: impl Into<String>) -> Self { Self(StatusCode::NOT_FOUND, msg.into()) }
    pub fn internal(msg: impl Into<String>) -> Self { Self(StatusCode::INTERNAL_SERVER_ERROR, msg.into()) }
    pub fn conflict(msg: impl Into<String>) -> Self { Self(StatusCode::CONFLICT, msg.into()) }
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
    fn from(e: std::io::Error) -> Self {
        let status = match e.kind() {
            std::io::ErrorKind::NotFound => StatusCode::NOT_FOUND,
            std::io::ErrorKind::PermissionDenied => StatusCode::FORBIDDEN,
            std::io::ErrorKind::AlreadyExists => StatusCode::CONFLICT,
            _ => StatusCode::INTERNAL_SERVER_ERROR,
        };
        Self(status, e.to_string())
    }
}

impl From<tokio::task::JoinError> for ApiError {
    fn from(e: tokio::task::JoinError) -> Self { Self::internal(format!("task failed: {e}")) }
}

pub type ApiResult<T> = Result<T, ApiError>;

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

pub struct IndexShared {
    pub running: AtomicBool,
    pub cancel: AtomicBool,
    pub scanned: AtomicU64,
    pub added: AtomicU64,
    pub started_at: AtomicU64,
    pub finished_at: AtomicU64,
    pub queue_total: AtomicU64,
    pub queue_done: AtomicU64,
    pub root: Mutex<String>,
    pub current: Mutex<String>,
    pub error: Mutex<Option<String>>,
}

impl IndexShared {
    pub fn new() -> Self {
        Self {
            running: AtomicBool::new(false),
            cancel: AtomicBool::new(false),
            scanned: AtomicU64::new(0),
            added: AtomicU64::new(0),
            started_at: AtomicU64::new(0),
            finished_at: AtomicU64::new(0),
            queue_total: AtomicU64::new(0),
            queue_done: AtomicU64::new(0),
            root: Mutex::new(String::new()),
            current: Mutex::new(String::new()),
            error: Mutex::new(None),
        }
    }
}

pub struct AppState {
    pub db_path: PathBuf,
    pub data_dir: PathBuf,
    pub idx: IndexShared,
    pub jobs: Jobs,
    pub grep_latest: AtomicU64,
    pub thumb_gate: tokio::sync::Semaphore,
}

pub type St = Arc<AppState>;

// ---------------------------------------------------------------------------
// Database helpers
// ---------------------------------------------------------------------------

pub fn open_db(path: &Path) -> rusqlite::Result<Connection> {
    let conn = Connection::open(path)?;
    conn.busy_timeout(Duration::from_secs(15))?;
    conn.execute_batch("PRAGMA synchronous=NORMAL; PRAGMA temp_store=MEMORY;")?;
    Ok(conn)
}

/// Run a closure with a fresh SQLite connection on the blocking pool.
/// WAL mode lets many readers run next to the indexer's writer.
pub async fn db<T, F>(st: &St, f: F) -> ApiResult<T>
where
    T: Send + 'static,
    F: FnOnce(&Connection) -> ApiResult<T> + Send + 'static,
{
    let path = st.db_path.clone();
    tokio::task::spawn_blocking(move || {
        let conn = open_db(&path)?;
        f(&conn)
    })
    .await?
}

/// Run any blocking closure (filesystem work) without stalling the async runtime.
pub async fn blocking<T, F>(f: F) -> ApiResult<T>
where
    T: Send + 'static,
    F: FnOnce() -> ApiResult<T> + Send + 'static,
{
    tokio::task::spawn_blocking(f).await?
}

// ---------------------------------------------------------------------------
// Entries
// ---------------------------------------------------------------------------

#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size: u64,
    pub mtime: u64,
    pub ctime: u64,
    pub ext: String,
    pub hidden: bool,
    pub readonly: bool,
    pub link: bool,
    pub label: Option<String>,
    pub star: bool,
}

#[cfg(windows)]
fn is_hidden(_name: &str, md: &Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    md.file_attributes() & 0x6 != 0 // hidden | system
}

#[cfg(not(windows))]
fn is_hidden(name: &str, _md: &Metadata) -> bool { name.starts_with('.') }

pub fn entry_from_md(path: &Path, name: String, md: &Metadata, link: bool) -> Entry {
    let is_dir = md.is_dir();
    let p = display_path(path);
    Entry {
        ext: if is_dir { String::new() } else { ext_of(&p) },
        hidden: is_hidden(&name, md),
        readonly: md.permissions().readonly(),
        size: if is_dir { 0 } else { md.len() },
        mtime: mtime_secs(md),
        ctime: secs(md.created()),
        name,
        path: p,
        is_dir,
        link,
        label: None,
        star: false,
    }
}

// ---------------------------------------------------------------------------
// Path helpers
// ---------------------------------------------------------------------------

/// Cleans up what the user typed or pasted (quotes, `C:` without a slash).
pub fn norm_path(raw: &str) -> PathBuf {
    let t = raw.trim().trim_matches('"');
    #[cfg(windows)]
    {
        if t.len() == 2 && t.ends_with(':') {
            return PathBuf::from(format!("{t}\\"));
        }
    }
    PathBuf::from(t)
}

pub fn display_path(p: &Path) -> String {
    let s = p.to_string_lossy().to_string();
    let b = s.as_bytes();
    // Drive and filesystem roots keep their trailing separator.
    let is_root = s == "/" || (b.len() == 3 && b[1] == b':' && (b[2] == b'\\' || b[2] == b'/'));
    if is_root {
        return s;
    }
    if s.len() > 1 && (s.ends_with('\\') || s.ends_with('/')) {
        let t = s.trim_end_matches(['\\', '/']);
        if t.is_empty() { s } else { t.to_string() }
    } else {
        s
    }
}

pub fn key_of(p: &str) -> String { p.to_lowercase() }

pub fn with_sep(key: &str) -> String {
    if key.ends_with('\\') || key.ends_with('/') { key.to_string() } else { format!("{key}{SEP}") }
}

/// `[lo, hi)` bounds so that `path_lower >= lo AND path_lower < hi` matches every
/// path below `prefix`, and can use the B-tree index (unlike `instr(...) = 1`).
pub fn prefix_range(prefix: &str) -> (String, String) {
    let lo = prefix.to_string();
    let mut hi = prefix.to_string();
    if let Some(last) = hi.pop() {
        hi.push(char::from_u32(last as u32 + 1).unwrap_or(last));
    }
    (lo, hi)
}

pub fn parent_of(p: &str) -> Option<String> {
    Path::new(p).parent().map(display_path).filter(|s| !s.is_empty())
}

pub fn file_name_of(p: &str) -> String {
    Path::new(p)
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| p.to_string())
}

pub fn ext_of(p: &str) -> String {
    Path::new(p)
        .extension()
        .map(|s| s.to_string_lossy().to_lowercase())
        .unwrap_or_default()
}

pub fn esc_like(s: &str) -> String {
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

pub fn home_dir() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
}

/// Rejects names that are unsafe or illegal on the host OS.
pub fn validate_name(name: &str) -> ApiResult<()> {
    let n = name.trim_end_matches([' ', '.']);
    if name.trim().is_empty() || n.is_empty() {
        return Err(ApiError::bad("Name cannot be empty"));
    }
    if name == "." || name == ".." {
        return Err(ApiError::bad("That name is not allowed"));
    }
    if name.contains('/') || name.contains('\\') || name.contains('\0') {
        return Err(ApiError::bad("Name cannot contain / or \\"));
    }
    if cfg!(windows) {
        if let Some(c) = name.chars().find(|c| matches!(c, '<' | '>' | ':' | '"' | '|' | '?' | '*') || (*c as u32) < 32) {
            return Err(ApiError::bad(format!("Name cannot contain “{c}”")));
        }
        let stem = n.split('.').next().unwrap_or("").to_uppercase();
        let reserved = ["CON", "PRN", "AUX", "NUL"];
        let is_com_lpt = (stem.starts_with("COM") || stem.starts_with("LPT"))
            && stem.len() == 4
            && stem.chars().last().map_or(false, |c| c.is_ascii_digit() && c != '0');
        if reserved.contains(&stem.as_str()) || is_com_lpt {
            return Err(ApiError::bad("That name is reserved by Windows"));
        }
        if name != n {
            return Err(ApiError::bad("Name cannot end with a space or a dot"));
        }
    }
    Ok(())
}

/// `name (2).ext`, `name (3).ext`, ... until the path is free.
pub fn unique_path(dir: &Path, name: &str) -> PathBuf {
    let first = dir.join(name);
    if std::fs::symlink_metadata(&first).is_err() {
        return first;
    }
    let (stem, ext) = match name.rfind('.') {
        Some(i) if i > 0 => (&name[..i], &name[i..]),
        _ => (name, ""),
    };
    for n in 2..10_000 {
        let cand = dir.join(format!("{stem} ({n}){ext}"));
        if std::fs::symlink_metadata(&cand).is_err() {
            return cand;
        }
    }
    dir.join(format!("{stem} (copy){ext}"))
}

// ---------------------------------------------------------------------------
// Time
// ---------------------------------------------------------------------------

pub fn now_secs() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

pub fn secs(t: std::io::Result<SystemTime>) -> u64 {
    t.ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

pub fn mtime_secs(md: &Metadata) -> u64 { secs(md.modified()) }

// ---------------------------------------------------------------------------
// Jobs: long-running work (copy, move, delete, zip, hashing, analysis)
// ---------------------------------------------------------------------------

pub const J_RUNNING: u8 = 0;
pub const J_DONE: u8 = 1;
pub const J_ERROR: u8 = 2;
pub const J_CANCELLED: u8 = 3;

pub struct Job {
    pub id: u64,
    pub kind: &'static str,
    pub title: String,
    pub started: u64,
    pub finished: AtomicU64,
    pub state: AtomicU8,
    pub done: AtomicU64,
    pub total: AtomicU64,
    pub bytes_done: AtomicU64,
    pub bytes_total: AtomicU64,
    pub cancel: AtomicBool,
    pub current: Mutex<String>,
    pub error: Mutex<Option<String>>,
    pub result: Mutex<Value>,
}

impl Job {
    pub fn cancelled(&self) -> bool { self.cancel.load(Ordering::Relaxed) }
    pub fn set_current(&self, s: &str) { if let Ok(mut c) = self.current.lock() { *c = s.to_string(); } }
    pub fn set_result(&self, v: Value) { if let Ok(mut r) = self.result.lock() { *r = v; } }
    pub fn add_bytes(&self, n: u64) { self.bytes_done.fetch_add(n, Ordering::Relaxed); }
    pub fn tick(&self) { self.done.fetch_add(1, Ordering::Relaxed); }

    fn end(&self, state: u8) {
        self.finished.store(now_secs(), Ordering::SeqCst);
        self.state.store(state, Ordering::SeqCst);
    }
    pub fn finish_ok(&self) { self.end(J_DONE) }
    pub fn finish_cancelled(&self) { self.end(J_CANCELLED) }
    pub fn finish_err(&self, msg: String) {
        if let Ok(mut e) = self.error.lock() { *e = Some(msg); }
        self.end(J_ERROR)
    }

    pub fn json(&self) -> Value {
        let state = match self.state.load(Ordering::SeqCst) {
            J_RUNNING => "running",
            J_DONE => "done",
            J_ERROR => "error",
            _ => "cancelled",
        };
        json!({
            "id": self.id,
            "kind": self.kind,
            "title": self.title,
            "state": state,
            "done": self.done.load(Ordering::Relaxed),
            "total": self.total.load(Ordering::Relaxed),
            "bytesDone": self.bytes_done.load(Ordering::Relaxed),
            "bytesTotal": self.bytes_total.load(Ordering::Relaxed),
            "current": self.current.lock().map(|c| c.clone()).unwrap_or_default(),
            "error": self.error.lock().ok().and_then(|e| e.clone()),
            "startedAt": self.started,
            "finishedAt": self.finished.load(Ordering::SeqCst),
        })
    }
}

pub struct Jobs {
    next: AtomicU64,
    list: Mutex<Vec<Arc<Job>>>,
}

impl Jobs {
    pub fn new() -> Self { Self { next: AtomicU64::new(1), list: Mutex::new(Vec::new()) } }

    pub fn create(&self, kind: &'static str, title: impl Into<String>) -> Arc<Job> {
        let job = Arc::new(Job {
            id: self.next.fetch_add(1, Ordering::SeqCst),
            kind,
            title: title.into(),
            started: now_secs(),
            finished: AtomicU64::new(0),
            state: AtomicU8::new(J_RUNNING),
            done: AtomicU64::new(0),
            total: AtomicU64::new(0),
            bytes_done: AtomicU64::new(0),
            bytes_total: AtomicU64::new(0),
            cancel: AtomicBool::new(false),
            current: Mutex::new(String::new()),
            error: Mutex::new(None),
            result: Mutex::new(Value::Null),
        });
        let mut list = self.list.lock().unwrap();
        list.push(job.clone());
        let finished = list.iter().filter(|j| j.state.load(Ordering::SeqCst) != J_RUNNING).count();
        if finished > 30 {
            let mut drop_n = finished - 30;
            list.retain(|j| {
                if drop_n > 0 && j.state.load(Ordering::SeqCst) != J_RUNNING {
                    drop_n -= 1;
                    false
                } else {
                    true
                }
            });
        }
        job
    }

    pub fn get(&self, id: u64) -> Option<Arc<Job>> {
        self.list.lock().unwrap().iter().find(|j| j.id == id).cloned()
    }

    pub fn snapshot(&self) -> Vec<Value> {
        self.list.lock().unwrap().iter().map(|j| j.json()).collect()
    }

    pub fn clear_finished(&self) {
        self.list.lock().unwrap().retain(|j| j.state.load(Ordering::SeqCst) == J_RUNNING);
    }
}
