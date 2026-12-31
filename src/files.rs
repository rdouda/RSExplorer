//! Reading file contents: raw streaming, previews, thumbnails, hashes, uploads and OS launchers.

use crate::{archive, common::*, sys};
use axum::{
    body::Body,
    extract::{Query, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Json, Response},
};
use futures_util::TryStreamExt;
use md5::Md5;
use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
use serde::Deserialize;
use serde_json::{json, Value};
use sha1::Sha1;
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
    time::{Duration, UNIX_EPOCH},
};
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio_util::io::{ReaderStream, StreamReader};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileQuery {
    path: String,
    download: Option<u8>,
    offset: Option<u64>,
    len: Option<u64>,
    size: Option<u32>,
    max: Option<u64>,
}

#[derive(Deserialize)]
pub struct PathReq { pub path: String }

fn meta_of(path: &Path) -> ApiResult<fs::Metadata> {
    fs::metadata(path).map_err(|e| ApiError::not_found(format!("File not found: {e}")))
}

// ---------------------------------------------------------------------------
// Metadata
// ---------------------------------------------------------------------------

pub async fn file_meta(Query(q): Query<FileQuery>) -> ApiResult<Json<Value>> {
    blocking(move || {
        let path = typed_path(&q.path);
        let lmd = fs::symlink_metadata(&path).map_err(|e| ApiError::not_found(format!("File not found: {e}")))?;
        let md = fs::metadata(&path).unwrap_or_else(|_| lmd.clone());
        let name = file_name_of(&path.to_string_lossy());
        let e = entry_for(&path, name, &lmd);
        let mime = if md.is_dir() { String::new() } else { mime_guess::from_path(&path).first_or_octet_stream().to_string() };
        Ok(Json(json!({
            "name": e.name, "path": e.path, "parent": parent_of(&e.path),
            "isDir": e.is_dir, "size": e.size, "mtime": e.mtime, "ctime": e.ctime,
            "atime": secs(md.accessed()),
            "ext": e.ext, "mime": mime, "readonly": e.readonly, "hidden": e.hidden, "link": e.link,
            "target": if e.link { fs::read_link(&path).ok().map(|t| t.to_string_lossy().to_string()) } else { None },
        })))
    })
    .await
}

/// What a music or video file says about itself, for the player.
pub async fn media_tags(Query(q): Query<FileQuery>) -> ApiResult<Json<Value>> {
    blocking(move || {
        let path = norm_path(&q.path);
        let md = meta_of(&path)?;
        // Reading the tags of a file stored online would download it.
        let online = sys::attr_flags(&md) & crate::fsindex::CLOUD != 0;
        let [title, artist, album] = if online { Default::default() } else { sys::media_tags(&path) };
        Ok(Json(json!({ "title": title, "artist": artist, "album": album })))
    })
    .await
}

// ---------------------------------------------------------------------------
// Text and hex previews
// ---------------------------------------------------------------------------

fn decode_text(buf: &[u8]) -> (String, &'static str) {
    if buf.starts_with(&[0xFF, 0xFE]) || buf.starts_with(&[0xFE, 0xFF]) {
        let le = buf[0] == 0xFF;
        let units: Vec<u16> = buf[2..]
            .chunks_exact(2)
            .map(|c| if le { u16::from_le_bytes([c[0], c[1]]) } else { u16::from_be_bytes([c[0], c[1]]) })
            .collect();
        return (String::from_utf16_lossy(&units), if le { "UTF-16 LE" } else { "UTF-16 BE" });
    }
    match buf.strip_prefix(&[0xEF, 0xBB, 0xBF]) {
        Some(b) => (String::from_utf8_lossy(b).to_string(), "UTF-8 with BOM"),
        None => (String::from_utf8_lossy(buf).to_string(), "UTF-8"),
    }
}

/// The reverse of `decode_text`.
fn encode_text(s: &str, encoding: &str) -> Option<Vec<u8>> {
    Some(match encoding {
        "UTF-8" => s.as_bytes().to_vec(),
        "UTF-8 with BOM" => [&[0xEF, 0xBB, 0xBF], s.as_bytes()].concat(),
        "UTF-16 LE" => [0xFF, 0xFE].into_iter().chain(s.encode_utf16().flat_map(u16::to_le_bytes)).collect(),
        "UTF-16 BE" => [0xFE, 0xFF].into_iter().chain(s.encode_utf16().flat_map(u16::to_be_bytes)).collect(),
        _ => return None,
    })
}

/// Changes whenever the file does, so an edit never overwrites somebody else's.
fn version_of(md: &fs::Metadata) -> String {
    let t = md.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map_or(0, |d| d.as_nanos());
    format!("{:x}-{t:x}", md.len())
}

/// Puts new contents in place in one step: a crash or a full disk leaves the old file whole.
fn replace_text(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    // A link stays a link; what it points to is changed.
    let path = &fs::canonicalize(path)?;
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    let tmp = path.with_file_name(format!(".{name}.{:x}.rsx-save", std::process::id()));
    let mut f = fs::File::options().write(true).create_new(true).open(&tmp)?;
    let done = f.write_all(bytes).and_then(|_| f.sync_all());
    drop(f);
    let done = done.and_then(|_| sys::replace_file(path, &tmp));
    if done.is_err() { let _ = fs::remove_file(&tmp); }
    done
}

const MAX_EDIT: usize = 8 << 20;

#[derive(Deserialize)]
pub struct SaveReq { path: String, content: String, encoding: String, version: String, #[serde(default)] force: bool }

pub async fn file_save(State(st): State<St>, Json(r): Json<SaveReq>) -> ApiResult<Json<Value>> {
    blocking(move || {
        let path = norm_path(&r.path);
        let md = meta_of(&path)?;
        if !md.is_file() { return Err(ApiError::bad("Path is not a file")); }
        if md.permissions().readonly() { return Err(ApiError::bad("This file is read-only")); }
        if !r.force && version_of(&md) != r.version { return Err(ApiError::conflict("The file was changed by another program")); }
        let bytes = encode_text(&r.content, &r.encoding).ok_or_else(|| ApiError::bad("Unknown text encoding"))?;
        if bytes.len() > MAX_EDIT { return Err(ApiError::bad("The text is too long to save here")); }
        replace_text(&path, &bytes).map_err(|e| ApiError::internal(format!("Could not save: {e}")))?;
        st.idx.touched(path.parent().map(Path::to_path_buf));
        let md = meta_of(&path)?;
        Ok(Json(json!({ "version": version_of(&md), "size": md.len(), "mtime": mtime_secs(&md) })))
    })
    .await
}

pub async fn file_text(Query(q): Query<FileQuery>) -> ApiResult<Json<Value>> {
    blocking(move || {
        let max = q.max.unwrap_or(1024 * 1024).clamp(1024, 8 * 1024 * 1024);
        let path = norm_path(&q.path);
        let md = meta_of(&path)?;
        if md.is_dir() { return Err(ApiError::bad("Path is a folder")); }
        let take_n = md.len().min(max);
        let mut buf = Vec::with_capacity(take_n as usize);
        fs::File::open(&path)?.take(take_n).read_to_end(&mut buf)?;
        let utf16 = buf.starts_with(&[0xFF, 0xFE]) || buf.starts_with(&[0xFE, 0xFF]);
        let is_text = utf16 || !buf.iter().take(8192).any(|b| *b == 0);
        let (content, encoding) = if is_text { decode_text(&buf) } else { (String::new(), "binary") };
        // Only what comes back byte for byte may be edited: other encodings would be damaged.
        let why = if md.len() > max { "This file is too large to edit here" }
            else if !is_text { "This is not a text file" }
            else if md.permissions().readonly() { "This file is read-only" }
            else if encode_text(&content, encoding).as_deref() != Some(&buf[..]) { "This file uses an older text encoding that cannot be saved here" }
            else { "" };
        Ok(Json(json!({
            "editable": why.is_empty(), "why": why, "version": version_of(&md),
            "isText": is_text, "content": content, "encoding": encoding,
            "size": md.len(), "truncated": md.len() > max,
        })))
    })
    .await
}

pub async fn file_hex(Query(q): Query<FileQuery>) -> ApiResult<Json<Value>> {
    blocking(move || {
        let path = norm_path(&q.path);
        let md = meta_of(&path)?;
        if md.is_dir() { return Err(ApiError::bad("Path is a folder")); }
        let offset = q.offset.unwrap_or(0).min(md.len());
        let len = q.len.unwrap_or(2048).clamp(16, 8192);
        let mut f = fs::File::open(&path)?;
        std::io::Seek::seek(&mut f, std::io::SeekFrom::Start(offset))?;
        let mut buf = Vec::new();
        f.take(len).read_to_end(&mut buf)?;
        let hex: String = buf.iter().map(|b| format!("{b:02x}")).collect();
        Ok(Json(json!({ "size": md.len(), "offset": offset, "hex": hex })))
    })
    .await
}

// ---------------------------------------------------------------------------
// Raw streaming (Range support, conditional requests)
// ---------------------------------------------------------------------------

fn needs_sandbox(mime: &str) -> bool {
    matches!(
        mime,
        "text/html" | "application/xhtml+xml" | "image/svg+xml" | "text/xml" | "application/xml"
    )
}

pub async fn serve_path(path: &Path, headers: &HeaderMap, force_download: bool, download_name: Option<String>) -> Response {
    let md = match tokio::fs::metadata(path).await {
        Ok(m) => m,
        Err(_) => return (StatusCode::NOT_FOUND, "file not found").into_response(),
    };
    if md.is_dir() {
        return (StatusCode::BAD_REQUEST, "path is a folder").into_response();
    }
    let size = md.len();
    let mime = mime_guess::from_path(path).first_or_octet_stream().to_string();
    let fname = download_name
        .or_else(|| path.file_name().map(|s| s.to_string_lossy().to_string()))
        .unwrap_or_default();
    let encoded = utf8_percent_encode(&fname, NON_ALPHANUMERIC).to_string();
    let disposition = if force_download { "attachment" } else { "inline" };
    let mtime_ns = md.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_nanos()).unwrap_or(0);
    let etag = format!("W/\"{size:x}-{mtime_ns:x}\"");

    let has_range = headers.contains_key(header::RANGE);
    if !has_range {
        if let Some(inm) = headers.get(header::IF_NONE_MATCH).and_then(|h| h.to_str().ok()) {
            if inm.split(',').any(|t| t.trim() == etag) {
                return Response::builder()
                    .status(StatusCode::NOT_MODIFIED)
                    .header(header::ETAG, &etag)
                    .body(Body::empty())
                    .unwrap();
            }
        }
    }

    let mut file = match tokio::fs::File::open(path).await {
        Ok(f) => f,
        Err(e) => {
            let status = if e.kind() == std::io::ErrorKind::PermissionDenied { StatusCode::FORBIDDEN } else { StatusCode::NOT_FOUND };
            return (status, e.to_string()).into_response();
        }
    };

    // bytes=a-b, bytes=a-, bytes=-n
    let range = headers
        .get(header::RANGE)
        .and_then(|h| h.to_str().ok())
        .and_then(|h| h.strip_prefix("bytes="))
        .and_then(|h| h.split(',').next())
        .and_then(|h| {
            let (a, b) = h.split_once('-')?;
            let (start, end) = if a.trim().is_empty() {
                let n: u64 = b.trim().parse().ok()?;
                (size.saturating_sub(n), size.saturating_sub(1))
            } else {
                let start: u64 = a.trim().parse().ok()?;
                let end: u64 = if b.trim().is_empty() { size.saturating_sub(1) } else { b.trim().parse().ok()? };
                (start, end.min(size.saturating_sub(1)))
            };
            if start > end || start >= size { None } else { Some((start, end)) }
        });

    let mut builder = Response::builder()
        .header(header::CONTENT_TYPE, &mime)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::ETAG, &etag)
        .header(header::CACHE_CONTROL, "no-cache")
        .header("x-content-type-options", "nosniff");
    if needs_sandbox(&mime) {
        // Local HTML/SVG must never run with access to this app's API.
        builder = builder.header("content-security-policy", "sandbox");
    }
    if let Ok(hv) = HeaderValue::from_str(&format!("{disposition}; filename*=UTF-8''{encoded}")) {
        builder = builder.header(header::CONTENT_DISPOSITION, hv);
    }

    let (status, len) = match range {
        Some((start, end)) => {
            if file.seek(std::io::SeekFrom::Start(start)).await.is_err() {
                return (StatusCode::INTERNAL_SERVER_ERROR, "seek failed").into_response();
            }
            builder = builder.header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{size}"));
            (StatusCode::PARTIAL_CONTENT, end - start + 1)
        }
        None => (StatusCode::OK, size),
    };
    builder
        .status(status)
        .header(header::CONTENT_LENGTH, len)
        .body(Body::from_stream(ReaderStream::with_capacity(file.take(len), 256 * 1024)))
        .unwrap_or_else(|_| (StatusCode::INTERNAL_SERVER_ERROR, "response failed").into_response())
}

pub async fn file_raw(Query(q): Query<FileQuery>, headers: HeaderMap) -> Response {
    serve_path(&norm_path(&q.path), &headers, q.download.unwrap_or(0) == 1, None).await
}

#[derive(Deserialize)]
pub struct TmpQuery { name: String, as_name: Option<String> }

/// Serves a finished ZIP built by a background job from the app's temp folder.
pub async fn tmp_download(State(st): State<St>, Query(q): Query<TmpQuery>, headers: HeaderMap) -> Response {
    if q.name.is_empty() || !q.name.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_') {
        return (StatusCode::BAD_REQUEST, "bad name").into_response();
    }
    serve_path(&st.data_dir.join("tmp").join(&q.name), &headers, true, q.as_name).await
}

// ---------------------------------------------------------------------------
// Thumbnails
// ---------------------------------------------------------------------------

fn hex_of(bytes: &[u8]) -> String { bytes.iter().map(|b| format!("{b:02x}")).collect() }

fn make_thumb(src: &Path, cache: &Path, size: u32) -> Result<(Vec<u8>, &'static str), String> {
    use image::{DynamicImage, ImageDecoder, ImageReader};
    let reader = ImageReader::open(src).map_err(|e| e.to_string())?.with_guessed_format().map_err(|e| e.to_string())?;
    let mut decoder = reader.into_decoder().map_err(|e| e.to_string())?;
    let orientation = decoder.orientation().unwrap_or(image::metadata::Orientation::NoTransforms);
    let mut img = DynamicImage::from_decoder(decoder).map_err(|e| e.to_string())?;
    img.apply_orientation(orientation);
    encode_thumb(img, cache, size)
}

fn encode_thumb(img: image::DynamicImage, cache: &Path, size: u32) -> Result<(Vec<u8>, &'static str), String> {
    let thumb = if img.width() > size || img.height() > size { img.thumbnail(size, size) } else { img };
    let has_alpha = thumb.color().has_alpha() && thumb.as_rgba8().map_or(true, |i| i.pixels().any(|p| p[3] < 255));
    let mut out = Vec::new();
    let mime = if has_alpha {
        thumb.write_to(&mut std::io::Cursor::new(&mut out), image::ImageFormat::Png).map_err(|e| e.to_string())?;
        "image/png"
    } else {
        let rgb = thumb.to_rgb8();
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 82)
            .encode_image(&rgb)
            .map_err(|e| e.to_string())?;
        "image/jpeg"
    };
    if let Some(dir) = cache.parent() { let _ = fs::create_dir_all(dir); }
    let _ = fs::write(cache, &out);
    Ok((out, mime))
}

pub async fn thumb(State(st): State<St>, Query(q): Query<FileQuery>) -> Response {
    let _permit = match st.thumb_gate.acquire().await {
        Ok(p) => p,
        Err(_) => return StatusCode::SERVICE_UNAVAILABLE.into_response(),
    };
    let size = q.size.unwrap_or(256).clamp(64, 1024);
    let path = norm_path(&q.path);
    let data_dir = st.data_dir.clone();
    let result = tokio::task::spawn_blocking(move || -> Result<(Vec<u8>, &'static str), (StatusCode, String)> {
        let md = fs::metadata(&path).map_err(|e| (StatusCode::NOT_FOUND, e.to_string()))?;
        if md.is_dir() { return Err((StatusCode::UNSUPPORTED_MEDIA_TYPE, "not previewable".into())); }
        // Never pull a file down from the cloud just to draw a thumbnail.
        if sys::attr_flags(&md) & crate::fsindex::CLOUD != 0 { return Err((StatusCode::UNSUPPORTED_MEDIA_TYPE, "stored online".into())); }
        let key = {
            let mut h = Sha1::new();
            h.update(key_of(&display_path(&path)).as_bytes());
            h.update(mtime_secs(&md).to_le_bytes());
            h.update(md.len().to_le_bytes());
            h.update(size.to_le_bytes());
            hex_of(&h.finalize())
        };
        let base = data_dir.join("thumbs").join(&key[..2]);
        for (ext, mime) in [("jpg", "image/jpeg"), ("png", "image/png")] {
            let cached = base.join(format!("{key}.{ext}"));
            if let Ok(bytes) = fs::read(&cached) { return Ok((bytes, mime)); }
        }
        // The cache file name only fixes the extension after we know the output type.
        let tmp = base.join(format!("{key}.tmp"));
        let simple = matches!(ext_of(&path.to_string_lossy()).as_str(), "jpg" | "jpeg" | "png" | "gif" | "webp" | "bmp") && md.len() < 80 << 20;
        let own = if simple { make_thumb(&path, &tmp, size) } else { Err("not a simple image".into()) };
        // Windows knows many more formats: video frames, PDF pages, Office files, program icons.
        let (bytes, mime) = own.or_else(|e| {
            let app = matches!(ext_of(&path.to_string_lossy()).as_str(), "exe" | "lnk" | "msi" | "appref-ms");
            let img = sys::shell_thumb(&path, size, app).ok_or(e)?;
            encode_thumb(image::DynamicImage::ImageRgba8(img), &tmp, size)
        }).map_err(|e| (StatusCode::UNSUPPORTED_MEDIA_TYPE, e))?;
        let final_name = base.join(format!("{key}.{}", if mime == "image/png" { "png" } else { "jpg" }));
        let _ = fs::rename(base.join(format!("{key}.tmp")), final_name);
        Ok((bytes, mime))
    })
    .await;

    match result {
        Ok(Ok((bytes, mime))) => Response::builder()
            .header(header::CONTENT_TYPE, mime)
            .header(header::CACHE_CONTROL, "public, max-age=31536000, immutable")
            .body(Body::from(bytes))
            .unwrap(),
        Ok(Err((status, msg))) => (status, msg).into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}

// ---------------------------------------------------------------------------
// Archives and checksums
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
pub struct ArchiveQuery { path: String, quick: Option<u8> }

/// `quick` is for the details pane, where nobody asked to read a large archive to its end.
pub async fn archive_list(Query(q): Query<ArchiveQuery>) -> ApiResult<Json<Value>> {
    blocking(move || {
        let path = norm_path(&q.path);
        meta_of(&path)?;
        let limit = Duration::from_millis(if q.quick == Some(1) { 1500 } else { 60_000 });
        let l = archive::list(&path, limit).map_err(ApiError::bad)?;
        let entries: Vec<Value> = l.items.iter().map(|i| json!({ "i": i.index, "name": i.name, "size": i.size, "mtime": i.mtime, "isDir": i.dir, "locked": i.locked })).collect();
        Ok(Json(json!({ "total": entries.len(), "entries": entries, "truncated": !l.complete })))
    })
    .await
}

#[derive(Deserialize)]
pub struct ArchiveOpenReq { path: String, index: usize }

/// Unpacks one file to a temporary place and says where, so it opens like any other.
pub async fn archive_open(State(st): State<St>, Json(r): Json<ArchiveOpenReq>) -> ApiResult<Json<Value>> {
    blocking(move || {
        let path = norm_path(&r.path);
        let md = meta_of(&path)?;
        let mut h = Sha1::new();
        h.update(format!("{}|{}|{}|{}", key_of(&display_path(&path)), mtime_secs(&md), md.len(), r.index));
        let base = st.data_dir.join("tmp").join(archive::OPENED).join(&hex_of(&h.finalize())[..16]);
        // Opened before: the same file again.
        let known = fs::read_dir(&base).ok().and_then(|d| d.flatten().next()).map(|f| f.path());
        let file = match known { Some(f) => f, None => archive::open_one(&path, r.index, &base).map_err(ApiError::bad)? };
        let e = entry_for(&file, file_name_of(&display_path(&file)), &fs::symlink_metadata(&file)?);
        Ok(Json(json!(e)))
    })
    .await
}

pub async fn file_hash(Query(q): Query<FileQuery>) -> ApiResult<Json<Value>> {
    blocking(move || {
        let path = norm_path(&q.path);
        let md = meta_of(&path)?;
        if md.is_dir() { return Err(ApiError::bad("Folders cannot be hashed")); }
        let mut f = fs::File::open(&path)?;
        let (mut m, mut s1, mut s256) = (Md5::new(), Sha1::new(), Sha256::new());
        let mut buf = vec![0u8; 1 << 20];
        loop {
            let n = f.read(&mut buf)?;
            if n == 0 { break; }
            m.update(&buf[..n]);
            s1.update(&buf[..n]);
            s256.update(&buf[..n]);
        }
        Ok(Json(json!({
            "md5": hex_of(&m.finalize()), "sha1": hex_of(&s1.finalize()), "sha256": hex_of(&s256.finalize()),
            "size": md.len(),
        })))
    })
    .await
}

// ---------------------------------------------------------------------------
// Upload (streamed straight to disk)
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
pub struct UploadQuery { path: String, name: String, conflict: Option<String> }

pub async fn upload(State(st): State<St>, Query(q): Query<UploadQuery>, body: Body) -> ApiResult<Json<Value>> {
    validate_name(&q.name)?;
    let dir = norm_path(&q.path);
    if !dir.is_dir() { return Err(ApiError::bad("Destination folder does not exist")); }
    let target = match q.conflict.as_deref() {
        Some("replace") => dir.join(&q.name),
        Some("skip") if dir.join(&q.name).exists() => return Ok(Json(json!({ "skipped": true }))),
        Some("skip") => dir.join(&q.name),
        _ => unique_path(&dir, &q.name),
    };
    let tmp = dir.join(format!(".{}.part", q.name));
    let stream = body.into_data_stream().map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e));
    let mut reader = StreamReader::new(stream);
    let mut file = tokio::fs::File::create(&tmp).await?;
    let copied = tokio::io::copy(&mut reader, &mut file).await;
    drop(file);
    if let Err(e) = copied {
        let _ = tokio::fs::remove_file(&tmp).await;
        return Err(e.into());
    }
    if target.exists() { let _ = tokio::fs::remove_file(&target).await; }
    tokio::fs::rename(&tmp, &target).await?;

    let t2 = target.clone();
    let _ = blocking(move || { st.idx.touched(t2.parent().map(Path::to_path_buf)); Ok(()) }).await;
    Ok(Json(json!({ "ok": true, "path": display_path(&target) })))
}

// ---------------------------------------------------------------------------
// OS integration
// ---------------------------------------------------------------------------

fn open_in_os(path: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    { sys::shell_open(path, None)?; }
    #[cfg(target_os = "macos")]
    { std::process::Command::new("open").arg(path).spawn()?; }
    #[cfg(all(unix, not(target_os = "macos")))]
    { std::process::Command::new("xdg-open").arg(path).spawn()?; }
    Ok(())
}

fn reveal_in_os(path: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        std::process::Command::new("explorer")
            .raw_arg(format!("/select,\"{}\"", display_path(path)))
            .spawn()?;
    }
    #[cfg(target_os = "macos")]
    { std::process::Command::new("open").arg("-R").arg(path).spawn()?; }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let parent = path.parent().unwrap_or(path);
        std::process::Command::new("xdg-open").arg(parent).spawn()?;
    }
    Ok(())
}

fn terminal_here(dir: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        if std::process::Command::new("wt.exe").arg("-d").arg(dir).spawn().is_ok() { return Ok(()); }
        std::process::Command::new("cmd").args(["/C", "start", "cmd.exe"]).current_dir(dir).spawn()?;
    }
    #[cfg(target_os = "macos")]
    { std::process::Command::new("open").args(["-a", "Terminal"]).arg(dir).spawn()?; }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        for bin in ["x-terminal-emulator", "gnome-terminal", "konsole", "xterm"] {
            if std::process::Command::new(bin).current_dir(dir).spawn().is_ok() { return Ok(()); }
        }
        return Err(std::io::Error::new(std::io::ErrorKind::NotFound, "no terminal emulator found"));
    }
    #[allow(unreachable_code)]
    Ok(())
}

fn code_here(path: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        std::process::Command::new("cmd")
            .creation_flags(0x0800_0000) // no console window
            .raw_arg(format!("/C code \"{}\"", display_path(path)))
            .spawn()?;
    }
    #[cfg(not(windows))]
    { std::process::Command::new("code").arg(path).spawn()?; }
    Ok(())
}

fn existing(path: &str) -> ApiResult<PathBuf> {
    let p = norm_path(path);
    if !p.exists() { return Err(ApiError::not_found("Path does not exist")); }
    Ok(p)
}

pub async fn open_path(State(st): State<St>, Json(req): Json<PathReq>) -> ApiResult<Json<Value>> {
    let p = existing(&req.path)?;
    let p2 = p.clone();
    blocking(move || open_in_os(&p2).map_err(|e| ApiError::internal(format!("Could not open: {e}")))).await?;
    db(&st, move |c| { crate::search::note_open(c, &display_path(&p)); Ok(()) }).await?;
    Ok(Json(json!({ "ok": true })))
}

pub async fn reveal_path(Json(req): Json<PathReq>) -> ApiResult<Json<Value>> {
    let p = existing(&req.path)?;
    reveal_in_os(&p).map_err(|e| ApiError::internal(format!("Could not reveal: {e}")))?;
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
pub struct LaunchReq { path: String, kind: String }

pub async fn launch(Json(req): Json<LaunchReq>) -> ApiResult<Json<Value>> {
    let p = existing(&req.path)?;
    let dir = if p.is_dir() { p.clone() } else { p.parent().map(|x| x.to_path_buf()).unwrap_or(p.clone()) };
    match req.kind.as_str() {
        "terminal" => terminal_here(&dir).map_err(|e| ApiError::internal(format!("Could not open a terminal: {e}")))?,
        "code" => code_here(&p).map_err(|e| ApiError::internal(format!("Could not start VS Code (is `code` on PATH?): {e}")))?,
        "with" => sys::open_with(&p),
        "admin" => blocking(move || sys::shell_open(&p, Some("runas")).map_err(|e| ApiError::internal(format!("Could not start: {e}")))).await?,
        _ => return Err(ApiError::bad("Unknown launcher")),
    }
    Ok(Json(json!({ "ok": true })))
}

// ---------------------------------------------------------------------------
// The Windows clipboard: copy here, paste anywhere (and the other way round)
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
pub struct ClipReq { paths: Vec<String>, cut: bool }

pub async fn clipboard_set(Json(req): Json<ClipReq>) -> ApiResult<Json<Value>> {
    let paths: Vec<PathBuf> = req.paths.iter().map(|p| norm_path(p)).collect();
    blocking(move || {
        if paths.is_empty() { sys::clipboard_clear(); } else { sys::clipboard_set_files(&paths, req.cut)?; }
        Ok(Json(json!({ "ok": true })))
    })
    .await
}

pub async fn clipboard_get() -> ApiResult<Json<Value>> {
    blocking(|| Ok(Json(match sys::clipboard_peek() {
        sys::Clipboard::Empty => json!({ "kind": "empty" }),
        sys::Clipboard::Image => json!({ "kind": "image" }),
        sys::Clipboard::Files { paths, cut } => json!({ "kind": "files", "paths": paths, "cut": cut }),
    })))
    .await
}

/// Saves a copied picture (a screenshot, say) as a PNG file.
pub async fn clipboard_save(State(st): State<St>, Json(req): Json<PathReq>) -> ApiResult<Json<Value>> {
    let dir = existing(&req.path)?;
    blocking(move || {
        let png = sys::clipboard_png().ok_or_else(|| ApiError::bad("There is no picture on the clipboard"))?;
        let out = unique_path(&dir, "Pasted image.png");
        fs::write(&out, png)?;
        st.idx.touched([dir]);
        Ok(Json(json!({ "path": display_path(&out) })))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn text_survives_a_round_trip() {
        for bytes in [&b"a\r\nb"[..], b"\xEF\xBB\xBFx", b"\xFF\xFEa\0\xE9\0", b"\xFE\xFF\0a", "日本".as_bytes(), b""] {
            let (s, enc) = decode_text(bytes);
            assert_eq!(encode_text(&s, enc).as_deref(), Some(bytes), "{enc}");
        }
        // Windows-1252: must be noticed, not turned into question marks.
        let (s, enc) = decode_text(b"caf\xE9");
        assert_ne!(encode_text(&s, enc).as_deref(), Some(&b"caf\xE9"[..]));
    }

    #[test]
    fn saving_replaces_the_contents_and_leaves_nothing_behind() {
        let d = std::env::temp_dir().join(format!("rsx-save-{}", std::process::id()));
        fs::create_dir_all(&d).unwrap();
        let f = d.join("Été [1].txt");
        fs::write(&f, "old and longer").unwrap();
        let before = version_of(&fs::metadata(&f).unwrap());
        replace_text(&f, b"new").unwrap();
        assert_eq!(fs::read_to_string(&f).unwrap(), "new");
        assert_ne!(version_of(&fs::metadata(&f).unwrap()), before);
        assert_eq!(fs::read_dir(&d).unwrap().count(), 1);
        fs::remove_dir_all(&d).unwrap();
    }
}
