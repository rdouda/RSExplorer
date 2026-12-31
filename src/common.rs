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

/// Requests from the API to the native window.
#[derive(Debug)]
pub enum UiEvent {
    /// Bring the last used window up.
    Show,
    /// The program was started again: a new window, or the given path.
    Launch(Option<String>),
    /// Close now: the installer or uninstaller is waiting.
    Quit,
    /// The user chose Quit.
    Leave,
    /// Win+E: show or put away the small launcher window.
    Quick,
    /// Raw message from the page in a window.
    Page(u32, String),
    /// Files dropped from another program: (window, drop target, paths).
    Dropped(u32, String, Vec<String>),
    Search,
    FullScreen(u32, bool),
    /// A window saved settings; the others should read them.
    SettingsChanged,
    /// "Open folders with RSExplorer" may have been turned on or off.
    IntegrationChanged,
    /// There is news about an update.
    UpdateChanged,
    /// An update may go in now if nobody is using the app.
    UpdateIfIdle,
}
pub type UiSender = Box<dyn Fn(UiEvent) + Send + Sync>;

pub struct AppState {
    pub db_path: PathBuf,
    pub data_dir: PathBuf,
    pub idx: Arc<crate::indexer::Indexer>,
    pub jobs: Jobs,
    pub grep_latest: AtomicU64,
    pub thumb_gate: tokio::sync::Semaphore,
    /// Secret of this run; every request must carry it.
    pub token: String,
    pub ui: std::sync::OnceLock<UiSender>,
    pub update: crate::update::Updater,
}

impl AppState {
    /// False when there is no window (running with `--serve`).
    pub fn tell_ui(&self, e: UiEvent) -> bool { self.ui.get().map(|f| f(e)).is_some() }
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

/// One of the user's settings, or null when it was never changed.
pub fn setting(db: &Path, key: &str) -> Value {
    open_db(db).ok()
        .and_then(|c| c.query_row("SELECT value FROM kv WHERE key = 'settings'", [], |r| r.get::<_, String>(0)).ok())
        .and_then(|s| serde_json::from_str::<Value>(&s).ok()).map(|v| v[key].clone()).unwrap_or(Value::Null)
}

/// Settings, labels and history. The file index itself lives in memory (`fsindex.rs`).
pub fn init_db(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        r#"
        PRAGMA journal_mode=WAL;
        CREATE TABLE IF NOT EXISTS labels (
            path         TEXT NOT NULL,
            path_lower   TEXT PRIMARY KEY,
            parent_lower TEXT NOT NULL,
            color        TEXT,
            star         INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_labels_parent ON labels(parent_lower);
        CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS opens (path_lower TEXT PRIMARY KEY, path TEXT NOT NULL, count INTEGER NOT NULL, last INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS history (day INTEGER NOT NULL, path TEXT NOT NULL, size INTEGER NOT NULL, PRIMARY KEY (day, path)) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS hashes (path_lower TEXT PRIMARY KEY, size INTEGER NOT NULL, mtime INTEGER NOT NULL, hash TEXT NOT NULL);
        "#,
    )?;
    // Before 1.0 every file was a row here, which could take gigabytes.
    let old: i64 = conn.query_row("SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'files'", [], |r| r.get(0))?;
    if old > 0 { conn.execute_batch("DROP TABLE files; DROP TABLE IF EXISTS roots; VACUUM;")?; }
    Ok(())
}

/// Run a closure with a fresh SQLite connection on the blocking pool.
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
    /// Everything inside a folder, when the index knows it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dir_size: Option<u64>,
    /// When the user last opened it from the app.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub opened: Option<u64>,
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
        ..Default::default()
    }
}

/// An entry for `path`, given its own metadata. Links (junctions too) take after
/// their target, but stay hidden when the link itself is, as in Explorer.
pub fn entry_for(path: &Path, name: String, own: &Metadata) -> Entry {
    if !own.file_type().is_symlink() {
        return entry_from_md(path, name, own, false);
    }
    let hidden = is_hidden(&name, own);
    let mut e = match std::fs::metadata(path) {
        Ok(target) => entry_from_md(path, name, &target, true),
        Err(_) => Entry { is_dir: false, ..entry_from_md(path, name, own, true) },
    };
    e.hidden |= hidden;
    e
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

/// A path the user typed, with `%NAME%` replaced by the environment variable.
/// A file really called that wins, and unknown names are left as they are.
pub fn typed_path(raw: &str) -> PathBuf {
    let path = norm_path(raw);
    if !cfg!(windows) || !raw.contains('%') || path.exists() {
        return path;
    }
    norm_path(&expand_vars(raw.trim().trim_matches('"')))
}

fn expand_vars(s: &str) -> String {
    let mut out = String::new();
    let mut rest = s;
    while let Some(start) = rest.find('%') {
        let after = &rest[start + 1..];
        let Some(end) = after.find('%') else { break };
        let name = &after[..end];
        match std::env::var(name) {
            Ok(value) if !name.is_empty() => {
                out.push_str(&rest[..start]);
                out.push_str(&value);
                rest = &after[end + 1..];
            }
            // Keep this `%`; the next one may open a real name.
            _ => {
                out.push_str(&rest[..start + 1]);
                rest = after;
            }
        }
    }
    out.push_str(rest);
    out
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

pub fn home_dir() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
}

/// Desktop, Documents, Downloads… wherever the user moved them.
pub fn known_folder(name: &str) -> Option<PathBuf> {
    #[cfg(windows)]
    {
        let value = match name { "Documents" => "Personal", "Downloads" => "{374DE290-123F-4565-9164-39C4925E467B}", "Pictures" => "My Pictures", "Music" => "My Music", "Videos" => "My Video", n => n };
        let key = winreg::RegKey::predef(winreg::enums::HKEY_CURRENT_USER).open_subkey(r"Software\Microsoft\Windows\CurrentVersion\Explorer\Shell Folders");
        if let Some(p) = key.ok().and_then(|k| k.get_value::<String, _>(value).ok()).map(PathBuf::from).filter(|p| p.is_dir()) { return Some(p); }
    }
    home_dir().map(|h| h.join(name)).filter(|p| p.is_dir())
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

    pub fn running(&self) -> bool { self.list.lock().unwrap().iter().any(|j| j.state.load(Ordering::SeqCst) == J_RUNNING) }

    pub fn clear_finished(&self) {
        self.list.lock().unwrap().retain(|j| j.state.load(Ordering::SeqCst) == J_RUNNING);
    }
}
