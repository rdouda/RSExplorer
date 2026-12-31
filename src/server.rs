//! The local web server: embedded UI, request guard and routes.

use crate::{analyze, app, browse, cleanup, common::*, files, indexer, ops, recycle, search, update};
use axum::{
    extract::{DefaultBodyLimit, Request, State},
    http::{header, HeaderMap, Method, StatusCode, Uri},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post, put},
    Router,
};
use rust_embed::RustEmbed;
use std::sync::Arc;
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

#[derive(Clone)]
struct Gate { port: u16, token: Arc<str> }

/// The server can read every file of the user, so it only talks to its own window:
/// * the `Host` header must be this server (blocks DNS rebinding);
/// * every API call must carry this run's secret, as a same-site cookie set when the window
///   opens (or as a header, for a second launch handing over a folder), so other programs'
///   pages and other users of this PC get nothing;
/// * state-changing requests must also carry a custom header, which other sites cannot send.
async fn guard(State(g): State<Gate>, req: Request, next: Next) -> Response {
    let h = req.headers();
    let text = |k| h.get(k).and_then(|v| v.to_str().ok()).unwrap_or("");
    let host = text(header::HOST).to_ascii_lowercase();
    if host != format!("127.0.0.1:{}", g.port) && host != format!("localhost:{}", g.port) {
        return (StatusCode::FORBIDDEN, "Unexpected Host header").into_response();
    }
    if req.uri().path().starts_with("/api") {
        let cookie = format!("rsx={}", g.token);
        let known = text(header::COOKIE).split(';').any(|c| c.trim() == cookie) || h.get("x-rsx-token").is_some_and(|v| v.as_bytes() == g.token.as_bytes());
        if !known { return (StatusCode::UNAUTHORIZED, "Open RSExplorer from its own window").into_response(); }
        let safe = matches!(*req.method(), Method::GET | Method::HEAD | Method::OPTIONS);
        if !safe && h.get("x-requested-with").is_none_or(|v| v != "rsexplorer") {
            return (StatusCode::FORBIDDEN, "Missing X-Requested-With header").into_response();
        }
    }
    // The window opens at `/?k=<secret>`; swap that for a cookie and a clean address.
    let hello = req.uri().path() == "/" && req.uri().query().is_some_and(|q| q == format!("k={}", g.token));
    if hello {
        return Response::builder().status(StatusCode::SEE_OTHER).header(header::LOCATION, "/")
            .header(header::SET_COOKIE, format!("rsx={}; Path=/; HttpOnly; SameSite=Strict", g.token)).body(axum::body::Body::empty()).unwrap();
    }
    next.run(req).await
}

pub fn router(state: St, port: u16) -> Router {
    let gate = Gate { port, token: state.token.as_str().into() };

    // JSON endpoints are gzip-compressed (large folder listings shrink ~10x).
    let json_api = Router::new()
        .route("/places", get(browse::places))
        .route("/drives/letters", get(browse::drive_letters))
        .route("/browse", get(browse::browse))
        .route("/watch", get(browse::watch))
        .route("/complete", get(browse::complete))
        .route("/subdirs", get(browse::subdirs))
        .route("/settings", get(browse::get_settings).put(browse::put_settings))
        .route("/labels", post(browse::set_labels))
        .route("/search", get(search::search))
        .route("/recent", get(search::recent))
        .route("/opened", post(search::opened))
        .route("/apps", get(search::apps))
        .route("/index/status", get(indexer::status))
        .route("/index/pause", post(indexer::pause))
        .route("/file/meta", get(files::file_meta))
        .route("/media/tags", get(files::media_tags))
        .route("/file/text", get(files::file_text))
        .route("/file/save", post(files::file_save))
        .route("/file/hex", get(files::file_hex))
        .route("/file/hash", get(files::file_hash))
        .route("/archive/list", get(files::archive_list))
        .route("/archive/open", post(files::archive_open))
        .route("/open", post(files::open_path))
        .route("/reveal", post(files::reveal_path))
        .route("/launch", post(files::launch))
        .route("/clipboard", get(files::clipboard_get).post(files::clipboard_set))
        .route("/clipboard/save", post(files::clipboard_save))
        .route("/fs/new-folder", post(ops::new_folder))
        .route("/fs/new-file", post(ops::new_file))
        .route("/fs/rename", post(ops::rename))
        .route("/fs/check", post(ops::check))
        .route("/fs/copy", post(ops::copy_items))
        .route("/fs/move", post(ops::move_items))
        .route("/fs/delete", post(ops::delete_items))
        .route("/fs/restore", post(ops::restore))
        .route("/bin", get(recycle::list))
        .route("/bin/restore", post(recycle::restore))
        .route("/bin/purge", post(recycle::purge))
        .route("/bin/empty", post(recycle::empty))
        .route("/fs/zip", post(ops::zip_items))
        .route("/fs/extract", post(ops::extract))
        .route("/jobs", get(ops::jobs_list))
        .route("/jobs/result", get(ops::job_result))
        .route("/jobs/cancel", post(ops::job_cancel))
        .route("/jobs/clear", post(ops::jobs_clear))
        .route("/analyze/size", get(analyze::dir_size))
        .route("/analyze/usage", get(analyze::usage))
        .route("/analyze/overview", get(analyze::overview))
        .route("/analyze/duplicates", post(analyze::find_duplicates))
        .route("/analyze/grep", post(analyze::grep))
        .route("/cleanup", get(cleanup::scan))
        .route("/cleanup/run", post(cleanup::run))
        .route("/app", get(app::info))
        .route("/app/integration", post(app::set_integration))
        .route("/app/show", post(app::show))
        .route("/app/quit", post(app::quit))
        .route("/update", get(update::status))
        .route("/update/check", post(update::check_now))
        .route("/update/seen", post(update::seen))
        .route("/update/install", post(update::install_now))
        .layer(CompressionLayer::new());

    // Media and downloads are streamed as-is (Range requests, progress, no re-compression).
    let media_api = Router::new()
        .route("/file/raw", get(files::file_raw))
        .route("/thumb", get(files::thumb))
        .route("/download", get(files::tmp_download))
        .route("/upload", put(files::upload).layer(DefaultBodyLimit::disable()));

    let api = json_api.merge(media_api).with_state(state);
    let assets = Router::new().fallback(static_handler).layer(CompressionLayer::new());
    Router::new().nest("/api", api).fallback_service(assets).layer(middleware::from_fn_with_state(gate, guard))
}
