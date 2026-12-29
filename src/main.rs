//! RSExplorer — a fast, local-only file explorer.
//!
//! Axum serves a small JSON API plus the web UI. The UI is embedded into the binary
//! for release builds (and read live from `static/` in debug builds).

mod analyze;
mod browse;
mod common;
mod files;
mod index;
mod ops;

use axum::{
    extract::{DefaultBodyLimit, Request, State},
    http::{header, HeaderMap, Method, StatusCode, Uri},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post, put},
    Router,
};
use common::*;
use rust_embed::RustEmbed;
use std::{path::PathBuf, sync::Arc, time::Duration};
use tokio::net::TcpListener;
use tower_http::compression::CompressionLayer;

#[derive(RustEmbed)]
#[folder = "static/"]
struct Assets;

// ---------------------------------------------------------------------------
// Static assets
// ---------------------------------------------------------------------------

async fn static_handler(uri: Uri, headers: HeaderMap) -> Response {
    let mut path = uri.path().trim_start_matches('/').to_string();
    if path.is_empty() { path = "index.html".into(); }
    let found = match Assets::get(&path) {
        Some(f) => Some((path.clone(), f)),
        // Unknown extension-less paths fall back to the app shell.
        None if !path.contains('.') => Assets::get("index.html").map(|f| ("index.html".to_string(), f)),
        None => None,
    };
    let Some((name, file)) = found else {
        return (StatusCode::NOT_FOUND, "not found").into_response();
    };
    let hash: String = file.metadata.sha256_hash().iter().map(|b| format!("{b:02x}")).collect();
    let etag = format!("\"{}\"", &hash[..24]);
    if headers.get(header::IF_NONE_MATCH).and_then(|h| h.to_str().ok()) == Some(etag.as_str()) {
        return Response::builder().status(StatusCode::NOT_MODIFIED).header(header::ETAG, etag).body(axum::body::Body::empty()).unwrap();
    }
    let mime = mime_guess::from_path(&name).first_or_octet_stream();
    let cache = if name.starts_with("fonts/") { "public, max-age=31536000, immutable" } else { "no-cache" };
    Response::builder()
        .header(header::CONTENT_TYPE, mime.as_ref())
        .header(header::ETAG, etag)
        .header(header::CACHE_CONTROL, cache)
        .header("x-content-type-options", "nosniff")
        .body(axum::body::Body::from(file.data.into_owned()))
        .unwrap()
}

// ---------------------------------------------------------------------------
// Request guard
// ---------------------------------------------------------------------------

/// Defends the local API against other websites:
/// * the `Host` header must be this server (blocks DNS rebinding), and
/// * state-changing requests must carry a custom header, which browsers will not
///   send cross-origin without a CORS preflight that this server never grants.
async fn guard(State(port): State<u16>, req: Request, next: Next) -> Response {
    let host_ok = req
        .headers()
        .get(header::HOST)
        .and_then(|h| h.to_str().ok())
        .map(|h| {
            let h = h.to_ascii_lowercase();
            h == format!("127.0.0.1:{port}") || h == format!("localhost:{port}") || h == format!("[::1]:{port}")
        })
        .unwrap_or(false);
    if !host_ok {
        return (StatusCode::FORBIDDEN, "Unexpected Host header").into_response();
    }
    let safe_method = matches!(*req.method(), Method::GET | Method::HEAD | Method::OPTIONS);
    if !safe_method && req.uri().path().starts_with("/api") {
        let ok = req.headers().get("x-requested-with").map_or(false, |v| v == "rsexplorer");
        if !ok {
            return (StatusCode::FORBIDDEN, "Missing X-Requested-With header").into_response();
        }
    }
    next.run(req).await
}

// ---------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------

fn data_dir() -> PathBuf {
    if let Some(base) = std::env::var_os("LOCALAPPDATA") { return PathBuf::from(base).join("rsexplorer"); }
    if let Some(base) = std::env::var_os("XDG_DATA_HOME") { return PathBuf::from(base).join("rsexplorer"); }
    if let Some(home) = std::env::var_os("HOME") {
        return PathBuf::from(home).join(".local").join("share").join("rsexplorer");
    }
    PathBuf::from(".rsexplorer-data")
}

fn init_state() -> Result<AppState, String> {
    let dir = data_dir();
    // Carry over the index and settings saved under the project's old name.
    let old = dir.with_file_name("file-explorer");
    if !dir.exists() && old.is_dir() {
        let _ = std::fs::rename(&old, &dir);
    }
    std::fs::create_dir_all(&dir).map_err(|e| format!("cannot create {}: {e}", dir.display()))?;
    let _ = std::fs::create_dir_all(dir.join("thumbs"));
    let _ = std::fs::create_dir_all(dir.join("tmp"));
    let db_path = dir.join("index.db");
    let conn = open_db(&db_path).map_err(|e| e.to_string())?;
    index::init_db(&conn).map_err(|e| e.to_string())?;
    Ok(AppState {
        db_path,
        data_dir: dir,
        idx: IndexShared::new(),
        jobs: Jobs::new(),
        grep_latest: Default::default(),
        thumb_gate: tokio::sync::Semaphore::new(3),
    })
}

/// Thumbnails older than a few weeks are dropped so the cache cannot grow forever.
fn prune_cache(dir: PathBuf) {
    let limit = Duration::from_secs(45 * 24 * 3600);
    if let Ok(top) = std::fs::read_dir(&dir) {
        for sub in top.flatten() {
            if let Ok(files) = std::fs::read_dir(sub.path()) {
                for f in files.flatten() {
                    let old = f.metadata().and_then(|m| m.accessed().or_else(|_| m.modified())).ok()
                        .and_then(|t| t.elapsed().ok()).map_or(false, |age| age > limit);
                    if old { let _ = std::fs::remove_file(f.path()); }
                }
            }
        }
    }
}

fn open_browser(url: &str) {
    #[cfg(windows)]
    { let _ = std::process::Command::new("explorer").arg(url).spawn(); }
    #[cfg(target_os = "macos")]
    { let _ = std::process::Command::new("open").arg(url).spawn(); }
    #[cfg(all(unix, not(target_os = "macos")))]
    { let _ = std::process::Command::new("xdg-open").arg(url).spawn(); }
}

#[tokio::main]
async fn main() {
    let state: St = match init_state() {
        Ok(s) => Arc::new(s),
        Err(e) => {
            eprintln!("Failed to open the index database: {e}");
            std::process::exit(1);
        }
    };
    let thumbs = state.data_dir.join("thumbs");
    tokio::task::spawn_blocking(move || prune_cache(thumbs));

    // JSON endpoints are gzip-compressed (large folder listings shrink ~10x).
    let json_api = Router::new()
        .route("/places", get(browse::places))
        .route("/browse", get(browse::browse))
        .route("/watch", get(browse::watch))
        .route("/complete", get(browse::complete))
        .route("/subdirs", get(browse::subdirs))
        .route("/settings", get(browse::get_settings).put(browse::put_settings))
        .route("/labels", post(browse::set_labels))
        .route("/search", get(index::search))
        .route("/stats", get(index::stats))
        .route("/extensions", get(index::extensions))
        .route("/roots", get(index::roots))
        .route("/index", post(index::start_index))
        .route("/index/status", get(index::index_status))
        .route("/index/cancel", post(index::index_cancel))
        .route("/index/remove", post(index::remove_root))
        .route("/file/meta", get(files::file_meta))
        .route("/file/text", get(files::file_text))
        .route("/file/hex", get(files::file_hex))
        .route("/file/hash", get(files::file_hash))
        .route("/archive/list", get(files::archive_list))
        .route("/open", post(files::open_path))
        .route("/reveal", post(files::reveal_path))
        .route("/launch", post(files::launch))
        .route("/fs/new-folder", post(ops::new_folder))
        .route("/fs/new-file", post(ops::new_file))
        .route("/fs/rename", post(ops::rename))
        .route("/fs/check", post(ops::check))
        .route("/fs/copy", post(ops::copy_items))
        .route("/fs/move", post(ops::move_items))
        .route("/fs/delete", post(ops::delete_items))
        .route("/fs/restore", post(ops::restore))
        .route("/fs/zip", post(ops::zip_items))
        .route("/fs/extract", post(ops::extract))
        .route("/jobs", get(ops::jobs_list))
        .route("/jobs/result", get(ops::job_result))
        .route("/jobs/cancel", post(ops::job_cancel))
        .route("/jobs/clear", post(ops::jobs_clear))
        .route("/analyze/size", get(analyze::dir_size))
        .route("/analyze/usage", get(analyze::usage))
        .route("/analyze/empty-dirs", get(analyze::empty_dirs))
        .route("/analyze/duplicates", post(analyze::find_duplicates))
        .route("/analyze/grep", post(analyze::grep))
        .layer(CompressionLayer::new());

    // Media and downloads are streamed as-is (Range requests, progress, no re-compression).
    let media_api = Router::new()
        .route("/file/raw", get(files::file_raw))
        .route("/thumb", get(files::thumb))
        .route("/download", get(files::tmp_download))
        .route("/upload", put(files::upload).layer(DefaultBodyLimit::disable()));

    let api = json_api.merge(media_api).with_state(state);
    let assets = Router::new().fallback(static_handler).layer(CompressionLayer::new());

    let port: u16 = std::env::var("PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(8787);
    let app = Router::new()
        .nest("/api", api)
        .fallback_service(assets)
        .layer(middleware::from_fn_with_state(port, guard));

    let addr = format!("127.0.0.1:{port}");
    let listener = match TcpListener::bind(&addr).await {
        Ok(l) => l,
        Err(e) => {
            eprintln!("Could not listen on {addr}: {e}. Set PORT to use another port.");
            std::process::exit(1);
        }
    };
    let url = format!("http://{addr}");
    println!("RSExplorer is running at {url}");
    if std::env::args().any(|a| a == "--open") { open_browser(&url); }
    axum::serve(listener, app).await.unwrap();
}
