//! Mutating file operations. Anything that can take time runs as a cancellable job.

use crate::common::*;
use crate::browse::{labels_deleted, labels_moved};
use axum::{
    extract::{Query, State},
    response::Json,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    fs,
    io::{Read, Write},
    panic::AssertUnwindSafe,
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, UNIX_EPOCH},
};
use walkdir::WalkDir;

// ---------------------------------------------------------------------------
// Job runner
// ---------------------------------------------------------------------------

fn spawn_job<F>(job: Arc<Job>, f: F)
where
    F: FnOnce(&Arc<Job>) -> Result<Value, String> + Send + 'static,
{
    tokio::task::spawn_blocking(move || {
        let outcome = std::panic::catch_unwind(AssertUnwindSafe(|| f(&job)));
        match outcome {
            Ok(Ok(v)) => {
                job.set_result(v);
                if job.cancelled() { job.finish_cancelled() } else { job.finish_ok() }
            }
            Ok(Err(msg)) => job.finish_err(msg),
            Err(_) => job.finish_err("The operation failed unexpectedly".into()),
        }
    });
}

fn set_error(job: &Job, errors: &[String]) {
    if errors.is_empty() { return; }
    let msg = if errors.len() == 1 {
        errors[0].clone()
    } else {
        format!("{} (and {} more)", errors[0], errors.len() - 1)
    };
    if let Ok(mut e) = job.error.lock() { *e = Some(msg); }
}

pub async fn jobs_list(State(st): State<St>) -> Json<Value> { Json(json!({ "jobs": st.jobs.snapshot() })) }

#[derive(Deserialize)]
pub struct IdQuery { id: u64 }

pub async fn job_result(State(st): State<St>, Query(q): Query<IdQuery>) -> ApiResult<Json<Value>> {
    let job = st.jobs.get(q.id).ok_or_else(|| ApiError::not_found("Unknown job"))?;
    let result = job.result.lock().map(|r| r.clone()).unwrap_or(Value::Null);
    Ok(Json(json!({ "job": job.json(), "result": result })))
}

#[derive(Deserialize)]
pub struct IdBody { id: Option<u64> }

pub async fn job_cancel(State(st): State<St>, Json(b): Json<IdBody>) -> Json<Value> {
    if let Some(id) = b.id {
        if let Some(j) = st.jobs.get(id) { j.cancel.store(true, std::sync::atomic::Ordering::SeqCst); }
    }
    Json(json!({ "ok": true }))
}

pub async fn jobs_clear(State(st): State<St>) -> Json<Value> {
    st.jobs.clear_finished();
    Json(json!({ "ok": true }))
}

// ---------------------------------------------------------------------------
// Small synchronous operations
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
pub struct NewReq { path: String, name: String, unique: Option<bool> }

async fn create_item(st: St, req: NewReq, dir: bool) -> ApiResult<Json<Value>> {
    validate_name(&req.name)?;
    let parent = norm_path(&req.path);
    if !parent.is_dir() { return Err(ApiError::bad("The destination folder does not exist")); }
    let target = if req.unique.unwrap_or(false) { unique_path(&parent, &req.name) } else { parent.join(&req.name) };
    let t2 = target.clone();
    blocking(move || {
        if dir {
            fs::create_dir(&t2).map_err(|e| {
                if e.kind() == std::io::ErrorKind::AlreadyExists { ApiError::conflict("A file or folder with that name already exists") } else { e.into() }
            })?;
        } else {
            fs::OpenOptions::new().write(true).create_new(true).open(&t2).map_err(|e| {
                if e.kind() == std::io::ErrorKind::AlreadyExists { ApiError::conflict("A file or folder with that name already exists") } else { e.into() }
            })?;
        }
        Ok(())
    })
    .await?;
    blocking(move || { st.idx.touched([parent]); Ok(()) }).await?;
    Ok(Json(json!({ "ok": true, "path": display_path(&target) })))
}

pub async fn new_folder(State(st): State<St>, Json(req): Json<NewReq>) -> ApiResult<Json<Value>> { create_item(st, req, true).await }
pub async fn new_file(State(st): State<St>, Json(req): Json<NewReq>) -> ApiResult<Json<Value>> { create_item(st, req, false).await }

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RenameReq { path: String, new_name: String }

pub async fn rename(State(st): State<St>, Json(req): Json<RenameReq>) -> ApiResult<Json<Value>> {
    validate_name(&req.new_name)?;
    let src = norm_path(&req.path);
    let parent = src.parent().map(|p| p.to_path_buf()).ok_or_else(|| ApiError::bad("Cannot rename a drive"))?;
    let dst = parent.join(&req.new_name);
    let (s2, d2) = (src.clone(), dst.clone());
    blocking(move || {
        if fs::symlink_metadata(&s2).is_err() { return Err(ApiError::not_found("The item no longer exists")); }
        let same_item = key_of(&display_path(&s2)) == key_of(&display_path(&d2));
        if !same_item && fs::symlink_metadata(&d2).is_ok() {
            return Err(ApiError::conflict("An item with that name already exists"));
        }
        fs::rename(&s2, &d2)?;
        Ok(())
    })
    .await?;
    let (from, to) = (display_path(&src), display_path(&dst));
    let idx = st.idx.clone();
    db(&st, move |c| { labels_moved(c, &from, &to); idx.touched([parent]); Ok(()) }).await?;
    Ok(Json(json!({ "ok": true, "path": display_path(&dst) })))
}

#[derive(Deserialize)]
pub struct CheckReq { paths: Vec<String>, dest: String }

/// Which items would collide with something already in the destination?
pub async fn check(Json(req): Json<CheckReq>) -> ApiResult<Json<Value>> {
    blocking(move || {
        let dest = norm_path(&req.dest);
        let mut conflicts = Vec::new();
        let mut same_folder = false;
        for p in &req.paths {
            let src = norm_path(p);
            let Some(name) = src.file_name() else { continue };
            let target = dest.join(name);
            if src.parent().map(|x| key_of(&display_path(x))) == Some(key_of(&display_path(&dest))) {
                same_folder = true;
                continue;
            }
            let (Ok(sm), Ok(tm)) = (fs::metadata(&src), fs::metadata(&target)) else { continue };
            if sm.is_dir() && tm.is_dir() { continue; } // folders merge
            conflicts.push(json!({
                "name": name.to_string_lossy(),
                "srcIsDir": sm.is_dir(), "dstIsDir": tm.is_dir(),
                "srcSize": sm.len(), "dstSize": tm.len(),
                "srcMtime": mtime_secs(&sm), "dstMtime": mtime_secs(&tm),
            }));
        }
        Ok(Json(json!({ "conflicts": conflicts, "sameFolder": same_folder })))
    })
    .await
}

// ---------------------------------------------------------------------------
// Copy and move
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, PartialEq)]
enum Policy { Replace, Skip, Keep }

fn policy_of(s: Option<&str>) -> Policy {
    match s { Some("replace") => Policy::Replace, Some("skip") => Policy::Skip, _ => Policy::Keep }
}

fn cancelled_err() -> std::io::Error { std::io::Error::new(std::io::ErrorKind::Interrupted, "Cancelled") }

fn remove_any(p: &Path) -> std::io::Result<()> {
    let md = fs::symlink_metadata(p)?;
    if md.is_dir() { fs::remove_dir_all(p) } else {
        if md.permissions().readonly() {
            let mut perms = md.permissions();
            #[allow(clippy::permissions_set_readonly_false)]
            perms.set_readonly(false);
            let _ = fs::set_permissions(p, perms);
        }
        fs::remove_file(p)
    }
}

fn tree_bytes(p: &Path) -> (u64, u64) {
    let (mut n, mut b) = (0u64, 0u64);
    for e in WalkDir::new(p).follow_links(false).into_iter().filter_map(|e| e.ok()) {
        if e.file_type().is_file() {
            n += 1;
            b += e.metadata().map(|m| m.len()).unwrap_or(0);
        }
    }
    (n, b)
}

fn copy_file(src: &Path, dst: &Path, job: &Job) -> std::io::Result<()> {
    let mut input = fs::File::open(src)?;
    let md = input.metadata()?;
    let mut out = fs::File::create(dst)?;
    let mut buf = vec![0u8; 1 << 20];
    loop {
        if job.cancelled() {
            drop(out);
            let _ = fs::remove_file(dst);
            return Err(cancelled_err());
        }
        let n = input.read(&mut buf)?;
        if n == 0 { break; }
        out.write_all(&buf[..n])?;
        job.add_bytes(n as u64);
    }
    if let Ok(t) = md.modified() { let _ = out.set_modified(t); }
    drop(out);
    let _ = fs::set_permissions(dst, md.permissions());
    Ok(())
}

fn copy_tree(src: &Path, dst: &Path, job: &Job, policy: Policy) -> std::io::Result<()> {
    let md = fs::symlink_metadata(src)?;
    if md.file_type().is_symlink() {
        // Copy what the link points at, like a normal file manager does.
        let target = fs::metadata(src)?;
        if target.is_dir() { return copy_tree_dir(src, dst, job, policy); }
        return copy_file(src, dst, job);
    }
    if md.is_dir() { copy_tree_dir(src, dst, job, policy) } else { copy_file(src, dst, job) }
}

fn copy_tree_dir(src: &Path, dst: &Path, job: &Job, policy: Policy) -> std::io::Result<()> {
    fs::create_dir_all(dst)?;
    for child in fs::read_dir(src)? {
        if job.cancelled() { return Err(cancelled_err()); }
        let child = child?;
        let target = dst.join(child.file_name());
        let src_is_dir = fs::metadata(child.path()).map(|m| m.is_dir()).unwrap_or(false);
        let exists = fs::symlink_metadata(&target).is_ok();
        let dst_is_dir = exists && fs::metadata(&target).map(|m| m.is_dir()).unwrap_or(false);
        if exists && !(src_is_dir && dst_is_dir) {
            match policy {
                Policy::Skip => { job.tick(); continue; }
                Policy::Replace => remove_any(&target)?,
                Policy::Keep => {
                    let t = unique_path(dst, &child.file_name().to_string_lossy());
                    copy_tree(&child.path(), &t, job, policy)?;
                    continue;
                }
            }
        }
        copy_tree(&child.path(), &target, job, policy)?;
    }
    Ok(())
}

fn move_item(src: &Path, dst: &Path, job: &Job, policy: Policy) -> std::io::Result<()> {
    if job.cancelled() { return Err(cancelled_err()); }
    let sm = fs::symlink_metadata(src)?;
    let dm = fs::symlink_metadata(dst).ok();
    if sm.is_dir() && dm.as_ref().map_or(false, |d| d.is_dir()) {
        for child in fs::read_dir(src)? {
            let child = child?;
            move_item(&child.path(), &dst.join(child.file_name()), job, policy)?;
        }
        let _ = fs::remove_dir(src);
        return Ok(());
    }
    let mut target = dst.to_path_buf();
    if dm.is_some() {
        match policy {
            Policy::Skip => { job.tick(); return Ok(()); }
            Policy::Keep => {
                let parent = dst.parent().unwrap_or(Path::new("."));
                target = unique_path(parent, &dst.file_name().unwrap_or_default().to_string_lossy());
            }
            Policy::Replace => remove_any(dst)?,
        }
    }
    if fs::rename(src, &target).is_ok() {
        job.add_bytes(if sm.is_dir() { 0 } else { sm.len() });
        return Ok(());
    }
    // Different drive (or locked): copy, then remove the original.
    if sm.is_dir() {
        let (_, bytes) = tree_bytes(src);
        job.bytes_total.fetch_add(bytes, std::sync::atomic::Ordering::Relaxed);
    }
    copy_tree(src, &target, job, policy)?;
    remove_any(src)
}

#[derive(Deserialize)]
pub struct TransferReq { paths: Vec<String>, dest: String, conflict: Option<String> }

pub async fn transfer(st: St, req: TransferReq, is_move: bool) -> ApiResult<Json<Value>> {
    let dest = norm_path(&req.dest);
    if !dest.is_dir() { return Err(ApiError::bad("The destination folder does not exist")); }
    if req.paths.is_empty() { return Err(ApiError::bad("Nothing to transfer")); }
    let policy = policy_of(req.conflict.as_deref());
    let sources: Vec<PathBuf> = req.paths.iter().map(|p| norm_path(p)).collect();
    let verb = if is_move { "Moving" } else { "Copying" };
    let title = if sources.len() == 1 {
        format!("{verb} “{}”", file_name_of(&display_path(&sources[0])))
    } else {
        format!("{verb} {} items", sources.len())
    };
    let job = st.jobs.create(if is_move { "move" } else { "copy" }, title);
    job.total.store(sources.len() as u64, std::sync::atomic::Ordering::Relaxed);
    let id = job.id;
    let st2 = st.clone();

    spawn_job(job, move |job| {
        if !is_move {
            let bytes: u64 = sources.iter().map(|s| tree_bytes(s).1).sum();
            job.bytes_total.store(bytes, std::sync::atomic::Ordering::Relaxed);
        }
        let mut results: Vec<Value> = Vec::new();
        let mut errors: Vec<String> = Vec::new();
        let dest_key = key_of(&display_path(&dest));

        for src in &sources {
            if job.cancelled() { break; }
            let name = match src.file_name() { Some(n) => n.to_os_string(), None => { errors.push("Cannot transfer a drive".into()); continue; } };
            let disp = name.to_string_lossy().to_string();
            job.set_current(&disp);
            let src_key = key_of(&display_path(src));
            let same_folder = src.parent().map(|p| key_of(&display_path(p))) == Some(dest_key.clone());

            // A folder cannot go inside itself.
            if src.is_dir() && (dest_key == src_key || dest_key.starts_with(&with_sep(&src_key))) {
                errors.push(format!("“{disp}” cannot be copied into itself"));
                job.tick();
                continue;
            }
            if is_move && same_folder { job.tick(); continue; }

            let mut target = dest.join(&name);
            let exists = fs::symlink_metadata(&target).is_ok();
            let both_dirs = exists && src.is_dir() && target.is_dir();
            let mut merged = both_dirs;
            if same_folder || (exists && !both_dirs && policy == Policy::Keep) {
                target = unique_path(&dest, &disp);
                merged = false;
            } else if exists && !both_dirs && policy == Policy::Skip {
                job.tick();
                continue;
            } else if exists && !both_dirs && policy == Policy::Replace && !is_move {
                if let Err(e) = remove_any(&target) { errors.push(format!("{disp}: {e}")); job.tick(); continue; }
            }

            let r = if is_move { move_item(src, &target, job, policy) } else { copy_tree(src, &target, job, policy) };
            match r {
                Ok(()) => results.push(json!({
                    "src": display_path(src), "dst": display_path(&target), "merged": merged,
                })),
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => break,
                Err(e) => errors.push(format!("{disp}: {e}")),
            }
            job.tick();
        }

        // Keep search results and labels in step with the disk.
        if let Ok(conn) = open_db(&st2.db_path) {
            for r in &results {
                let (s, d) = (r["src"].as_str().unwrap_or(""), r["dst"].as_str().unwrap_or(""));
                if is_move {
                    if r["merged"].as_bool().unwrap_or(false) {
                        labels_deleted(&conn, s);
                    } else {
                        labels_moved(&conn, s, d);
                    }
                }
            }
        }
        let changed = sources.iter().filter(|_| is_move).filter_map(|s| s.parent().map(Path::to_path_buf));
        st2.idx.touched(changed.chain([dest.clone()]));
        set_error(job, &errors);
        Ok(json!({ "results": results }))
    });
    Ok(Json(json!({ "id": id })))
}

pub async fn copy_items(State(st): State<St>, Json(req): Json<TransferReq>) -> ApiResult<Json<Value>> { transfer(st, req, false).await }
pub async fn move_items(State(st): State<St>, Json(req): Json<TransferReq>) -> ApiResult<Json<Value>> { transfer(st, req, true).await }

// ---------------------------------------------------------------------------
// Delete and restore
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
pub struct DeleteReq { paths: Vec<String>, permanent: Option<bool> }

pub async fn delete_items(State(st): State<St>, Json(req): Json<DeleteReq>) -> ApiResult<Json<Value>> {
    if req.paths.is_empty() { return Err(ApiError::bad("Nothing to delete")); }
    let permanent = req.permanent.unwrap_or(false);
    let paths: Vec<PathBuf> = req.paths.iter().map(|p| norm_path(p)).collect();
    let title = match (paths.len(), permanent) {
        (1, false) => format!("Moving “{}” to the Recycle Bin", file_name_of(&display_path(&paths[0]))),
        (1, true) => format!("Deleting “{}”", file_name_of(&display_path(&paths[0]))),
        (n, false) => format!("Moving {n} items to the Recycle Bin"),
        (n, true) => format!("Deleting {n} items"),
    };
    let job = st.jobs.create("delete", title);
    job.total.store(paths.len() as u64, std::sync::atomic::Ordering::Relaxed);
    let id = job.id;
    let st2 = st.clone();

    spawn_job(job, move |job| {
        let mut deleted: Vec<String> = Vec::new();
        let mut errors: Vec<String> = Vec::new();
        for p in &paths {
            if job.cancelled() { break; }
            let disp = display_path(p);
            job.set_current(&file_name_of(&disp));
            let r: Result<(), String> = if permanent {
                remove_any(p).map_err(|e| e.to_string())
            } else {
                trash::delete(p).map_err(|e| e.to_string())
            };
            match r {
                Ok(()) => deleted.push(disp),
                Err(e) => errors.push(format!("{}: {e}", file_name_of(&display_path(p)))),
            }
            job.tick();
        }
        if let Ok(conn) = open_db(&st2.db_path) {
            for d in &deleted { labels_deleted(&conn, d); }
        }
        st2.idx.touched(paths.iter().filter_map(|p| p.parent().map(Path::to_path_buf)));
        set_error(job, &errors);
        Ok(json!({ "deleted": deleted, "permanent": permanent }))
    });
    Ok(Json(json!({ "id": id })))
}

#[cfg(any(windows, all(unix, not(target_os = "macos"))))]
fn restore_from_trash(paths: &[String]) -> Result<usize, String> {
    use trash::os_limited::{list, restore_all};
    let items = list().map_err(|e| e.to_string())?;
    let mut chosen = Vec::new();
    for p in paths {
        let want = key_of(&display_path(&norm_path(p)));
        let best = items
            .iter()
            .filter(|it| key_of(&display_path(&it.original_path())) == want)
            .max_by_key(|it| it.time_deleted);
        if let Some(b) = best { chosen.push(b.clone()); }
    }
    let n = chosen.len();
    restore_all(chosen).map_err(|e| e.to_string())?;
    Ok(n)
}

#[cfg(not(any(windows, all(unix, not(target_os = "macos")))))]
fn restore_from_trash(_paths: &[String]) -> Result<usize, String> {
    Err("Restoring from the Trash is not supported on this platform. Open the Trash to restore items.".into())
}

#[derive(Deserialize)]
pub struct RestoreReq { paths: Vec<String> }

pub async fn restore(State(st): State<St>, Json(req): Json<RestoreReq>) -> ApiResult<Json<Value>> {
    let paths = req.paths.clone();
    let n = blocking(move || restore_from_trash(&paths).map_err(ApiError::internal)).await?;
    blocking(move || { st.idx.touched(req.paths.iter().filter_map(|p| norm_path(p).parent().map(Path::to_path_buf))); Ok(()) }).await?;
    Ok(Json(json!({ "ok": true, "restored": n })))
}

// ---------------------------------------------------------------------------
// ZIP
// ---------------------------------------------------------------------------

/// Unix seconds → ZIP's DOS date/time (UTC; the `time` crate is not needed for this).
fn zip_time(secs: u64) -> Option<zip::DateTime> {
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    // civil-from-days (Howard Hinnant)
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u8;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u8;
    let y = (if m <= 2 { y + 1 } else { y }) as u16;
    zip::DateTime::from_date_and_time(y, m, d, (rem / 3600) as u8, ((rem % 3600) / 60) as u8, (rem % 60) as u8).ok()
}

fn zip_paths(job: &Job, paths: &[PathBuf], out: &Path) -> Result<(), String> {
    let file = fs::File::create(out).map_err(|e| e.to_string())?;
    let mut zw = zip::ZipWriter::new(file);
    let base_opts = zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated)
        .large_file(true);
    let mut buf = vec![0u8; 1 << 20];

    for top in paths {
        let base = top.parent().unwrap_or(Path::new(""));
        for entry in WalkDir::new(top).follow_links(false).into_iter().filter_map(|e| e.ok()) {
            if job.cancelled() { drop(zw); let _ = fs::remove_file(out); return Err("Cancelled".into()); }
            let Ok(rel) = entry.path().strip_prefix(base) else { continue };
            let name = rel.components().map(|c| c.as_os_str().to_string_lossy().to_string()).collect::<Vec<_>>().join("/");
            if name.is_empty() { continue; }
            let md = match entry.metadata() { Ok(m) => m, Err(_) => continue };
            let mut opts = base_opts;
            if let Some(t) = zip_time(mtime_secs(&md)) { opts = opts.last_modified_time(t); }
            if entry.file_type().is_dir() {
                zw.add_directory(format!("{name}/"), opts).map_err(|e| e.to_string())?;
            } else if entry.file_type().is_file() {
                job.set_current(&name);
                let Ok(mut f) = fs::File::open(entry.path()) else { continue };
                zw.start_file(name, opts).map_err(|e| e.to_string())?;
                loop {
                    let n = f.read(&mut buf).map_err(|e| e.to_string())?;
                    if n == 0 { break; }
                    zw.write_all(&buf[..n]).map_err(|e| e.to_string())?;
                    job.add_bytes(n as u64);
                }
                job.tick();
            }
        }
    }
    zw.finish().map_err(|e| e.to_string())?;
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ZipReq {
    paths: Vec<String>,
    /// Folder to save the archive in. Omit to build a temporary download.
    dest: Option<String>,
    name: Option<String>,
}

fn prune_tmp(dir: &Path) {
    if let Ok(rd) = fs::read_dir(dir) {
        for e in rd.flatten() {
            let old = e.metadata().and_then(|m| m.modified()).ok()
                .and_then(|t| t.elapsed().ok())
                .map_or(false, |age| age > Duration::from_secs(2 * 3600));
            if old { let _ = fs::remove_file(e.path()); }
        }
    }
}

pub async fn zip_items(State(st): State<St>, Json(req): Json<ZipReq>) -> ApiResult<Json<Value>> {
    if req.paths.is_empty() { return Err(ApiError::bad("Nothing to compress")); }
    let paths: Vec<PathBuf> = req.paths.iter().map(|p| norm_path(p)).collect();
    let default_name = if paths.len() == 1 {
        paths[0].file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_else(|| "archive".into())
    } else {
        paths[0].parent().and_then(|p| p.file_name()).map(|s| s.to_string_lossy().to_string()).unwrap_or_else(|| "archive".into())
    };
    let base = req.name.clone().filter(|n| !n.trim().is_empty()).unwrap_or(default_name);
    let base = base.strip_suffix(".zip").unwrap_or(&base).to_string();
    validate_name(&base)?;
    let archive_name = format!("{base}.zip");

    let job = st.jobs.create("zip", format!("Compressing to “{archive_name}”"));
    let id = job.id;
    let st2 = st.clone();
    let dest_dir = req.dest.clone().map(|d| norm_path(&d));
    if let Some(d) = &dest_dir {
        if !d.is_dir() { return Err(ApiError::bad("The destination folder does not exist")); }
    }

    spawn_job(job, move |job| {
        let (files, bytes): (u64, u64) = paths.iter().map(|p| tree_bytes(p)).fold((0, 0), |a, b| (a.0 + b.0, a.1 + b.1));
        job.total.store(files, std::sync::atomic::Ordering::Relaxed);
        job.bytes_total.store(bytes, std::sync::atomic::Ordering::Relaxed);

        match dest_dir {
            Some(dir) => {
                let out = unique_path(&dir, &archive_name);
                zip_paths(job, &paths, &out)?;
                st2.idx.touched(out.parent().map(Path::to_path_buf));
                Ok(json!({ "path": display_path(&out), "results": [{ "src": "", "dst": display_path(&out) }] }))
            }
            None => {
                let tmp = st2.data_dir.join("tmp");
                let _ = fs::create_dir_all(&tmp);
                prune_tmp(&tmp);
                let stored = format!("zip-{}-{}.zip", job.id, now_secs());
                zip_paths(job, &paths, &tmp.join(&stored))?;
                Ok(json!({ "download": stored, "asName": archive_name }))
            }
        }
    });
    Ok(Json(json!({ "id": id })))
}

#[derive(Deserialize)]
pub struct ExtractReq { path: String, dest: Option<String> }

pub async fn extract(State(st): State<St>, Json(req): Json<ExtractReq>) -> ApiResult<Json<Value>> {
    let src = norm_path(&req.path);
    if !src.is_file() { return Err(ApiError::not_found("Archive not found")); }
    let parent = src.parent().map(|p| p.to_path_buf()).unwrap_or_default();
    let stem = src.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_else(|| "extracted".into());
    let dest = match &req.dest {
        Some(d) => norm_path(d),
        None => unique_path(&parent, &stem),
    };
    let job = st.jobs.create("extract", format!("Extracting “{}”", file_name_of(&display_path(&src))));
    let id = job.id;
    let st2 = st.clone();

    spawn_job(job, move |job| {
        let file = fs::File::open(&src).map_err(|e| e.to_string())?;
        let mut zip = zip::ZipArchive::new(file).map_err(|e| format!("Not a readable ZIP archive: {e}"))?;
        let total_bytes: u64 = (0..zip.len()).filter_map(|i| zip.by_index_raw(i).ok().map(|f| f.size())).sum();
        job.total.store(zip.len() as u64, std::sync::atomic::Ordering::Relaxed);
        job.bytes_total.store(total_bytes, std::sync::atomic::Ordering::Relaxed);
        fs::create_dir_all(&dest).map_err(|e| e.to_string())?;
        let mut buf = vec![0u8; 1 << 20];

        for i in 0..zip.len() {
            if job.cancelled() { break; }
            let mut f = zip.by_index(i).map_err(|e| e.to_string())?;
            // `enclosed_name` rejects entries that try to escape the folder (zip-slip).
            let Some(rel) = f.enclosed_name() else { job.tick(); continue };
            let out = dest.join(rel);
            job.set_current(&f.name().to_string());
            if f.is_dir() {
                fs::create_dir_all(&out).map_err(|e| e.to_string())?;
            } else {
                if let Some(p) = out.parent() { fs::create_dir_all(p).map_err(|e| e.to_string())?; }
                let mut w = fs::File::create(&out).map_err(|e| e.to_string())?;
                loop {
                    let n = f.read(&mut buf).map_err(|e| e.to_string())?;
                    if n == 0 { break; }
                    w.write_all(&buf[..n]).map_err(|e| e.to_string())?;
                    job.add_bytes(n as u64);
                }
            }
            job.tick();
        }
        st2.idx.touched(dest.parent().map(Path::to_path_buf));
        Ok(json!({ "path": display_path(&dest), "results": [{ "src": "", "dst": display_path(&dest) }] }))
    });
    let _ = UNIX_EPOCH;
    Ok(Json(json!({ "id": id })))
}
