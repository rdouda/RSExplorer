//! Folder listing, drives, path completion, folder tree, settings and labels.

use crate::common::*;
use axum::{
    extract::{Query, State},
    response::Json,
};
use rusqlite::{params, Connection};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

#[derive(Deserialize)]
pub struct PathQuery { pub path: Option<String> }

fn required_path(q: &PathQuery) -> ApiResult<std::path::PathBuf> {
    let raw = q.path.clone().unwrap_or_default();
    if raw.trim().is_empty() {
        return Err(ApiError::bad("path is required"));
    }
    Ok(norm_path(&raw))
}

fn io_err(prefix: &str, e: std::io::Error) -> ApiError {
    let ApiError(status, msg) = ApiError::from(e);
    ApiError(status, format!("{prefix}: {msg}"))
}

/// Opens a folder for listing. Windows denies this on its compatibility
/// junctions (`Application Data`, `My Documents`…), so follow those to the target.
fn list_dir(p: &Path) -> std::io::Result<(PathBuf, fs::ReadDir)> {
    match fs::read_dir(p) {
        Ok(rd) => Ok((p.to_path_buf(), rd)),
        Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => match fs::read_link(p) {
            Ok(target) => fs::read_dir(&target).map(|rd| (target, rd)),
            Err(_) => Err(e),
        },
        Err(e) => Err(e),
    }
}

// ---------------------------------------------------------------------------
// Places
// ---------------------------------------------------------------------------

/// Changes when a drive is plugged in or pulled out. The window then asks for `places` again.
pub async fn drive_letters() -> Json<Value> { Json(json!({ "letters": crate::sys::drive_letters() })) }

pub async fn places() -> ApiResult<Json<Value>> {
    blocking(|| {
        let disks = sysinfo::Disks::new_with_refreshed_list();
        let mut drives = Vec::new();
        let mut seen = std::collections::HashSet::new();
        for d in disks.list() {
            let mount = d.mount_point().to_string_lossy().to_string();
            let fs = d.file_system().to_string_lossy().to_string();
            if mount.is_empty() || !seen.insert(mount.clone()) { continue; }
            if !cfg!(windows) {
                let noisy = ["tmpfs", "devtmpfs", "squashfs", "ramfs", "proc", "sysfs", "cgroup", "cgroup2", "efivarfs"];
                if noisy.contains(&fs.as_str()) || !Path::new(&mount).is_dir() { continue; }
                if ["/proc", "/sys", "/dev", "/run", "/boot/efi", "/snap"].iter().any(|p| mount.starts_with(p)) { continue; }
            }
            let total = d.total_space();
            if total == 0 { continue; }
            let name = d.name().to_string_lossy().to_string();
            drives.push(json!({
                "name": if name.is_empty() { mount.clone() } else { name },
                "mount": mount,
                "fs": fs,
                "kind": format!("{:?}", d.kind()),
                "removable": d.is_removable(),
                "total": total,
                "free": d.available_space(),
            }));
        }
        drives.sort_by(|a, b| a["mount"].as_str().cmp(&b["mount"].as_str()));

        let mut quick = Vec::new();
        let home = home_dir();
        if let Some(home) = &home {
            for (name, sub) in [
                ("Home", ""), ("Desktop", "Desktop"), ("Documents", "Documents"), ("Downloads", "Downloads"),
                ("Pictures", "Pictures"), ("Music", "Music"), ("Videos", "Videos"),
            ] {
                if let Some(p) = if sub.is_empty() { Some(home.clone()) } else { known_folder(sub) } {
                    quick.push(json!({ "name": name, "path": display_path(&p) }));
                }
            }
        }
        let platform = if cfg!(windows) { "windows" } else if cfg!(target_os = "macos") { "macos" } else { "linux" };
        Ok(Json(json!({
            "drives": drives,
            "places": quick,
            "home": home.map(|h| display_path(&h)),
            "platform": platform,
            "sep": SEP.to_string(),
        })))
    })
    .await
}

// ---------------------------------------------------------------------------
// Browse
// ---------------------------------------------------------------------------

/// Entries beyond this are not counted: the directory's own timestamp still changes.
const SIG_CAP: usize = 20_000;

fn dir_mtime_nanos(p: &Path) -> u128 {
    fs::metadata(p)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0)
}

fn dir_signature(p: &Path) -> String {
    let count = fs::read_dir(p).map(|rd| rd.take(SIG_CAP).count()).unwrap_or(0);
    format!("{}-{count}", dir_mtime_nanos(p))
}

pub async fn browse(State(st): State<St>, Query(q): Query<PathQuery>) -> ApiResult<Json<Value>> {
    let p = required_path(&q)?;
    blocking(move || {
        let (p, rd) = list_dir(&p).map_err(|e| io_err("Cannot open folder", e))?;
        let disp = display_path(&p);

        // Signature timestamp is taken before listing so a change during the read is not missed.
        let mtime_before = dir_mtime_nanos(&p);
        let mut raw_count = 0usize;
        let mut entries: Vec<Entry> = Vec::new();
        for item in rd.flatten() {
            raw_count += 1;
            let md = match item.metadata() { Ok(m) => m, Err(_) => continue };
            let name = item.file_name().to_string_lossy().to_string();
            entries.push(entry_for(&item.path(), name, &md));
        }

        // Folder sizes are already known to the index.
        let mut indexed = false;
        {
            let ix = st.idx.read();
            if let Some(id) = ix.covers(&disp) {
                indexed = true;
                let sizes: HashMap<&[u8], u64> = ix.children(id).map(|c| &ix.nodes[c as usize]).filter(|n| n.is_dir()).map(|n| (ix.lower(n), n.size)).collect();
                for e in entries.iter_mut().filter(|e| e.is_dir && !e.link) {
                    e.dir_size = sizes.get(crate::fsindex::fold(&e.name).as_bytes()).copied();
                }
            }
        }

        // Labels and stars live in SQLite, keyed by parent folder.
        if let Ok(conn) = open_db(&st.db_path) {
            if let Ok(mut stmt) = conn.prepare("SELECT path_lower, color, star FROM labels WHERE parent_lower = ?1") {
                let map: HashMap<String, (Option<String>, bool)> = stmt
                    .query_map(params![key_of(&disp)], |r| {
                        Ok((r.get::<_, String>(0)?, (r.get::<_, Option<String>>(1)?, r.get::<_, i64>(2)? != 0)))
                    })
                    .map(|rows| rows.filter_map(|r| r.ok()).collect())
                    .unwrap_or_default();
                if !map.is_empty() {
                    for e in entries.iter_mut() {
                        if let Some((color, star)) = map.get(&key_of(&e.path)) {
                            e.label = color.clone();
                            e.star = *star;
                        }
                    }
                }
            }
        }

        entries.sort_by(|a, b| {
            b.is_dir.cmp(&a.is_dir).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
        });
        let folders = entries.iter().filter(|e| e.is_dir).count();
        let files = entries.len() - folders;
        let total_size: u64 = entries.iter().filter(|e| !e.is_dir).map(|e| e.size).sum();

        Ok(Json(json!({
            "name": file_name_of(&disp),
            "parent": parent_of(&disp),
            "sig": format!("{mtime_before}-{}", raw_count.min(SIG_CAP)),
            "path": disp,
            "indexed": indexed,
            "entries": entries,
            "folders": folders,
            "files": files,
            "totalSize": total_size,
        })))
    })
    .await
}

/// Cheap change detector so open folders refresh themselves.
pub async fn watch(Query(q): Query<PathQuery>) -> ApiResult<Json<Value>> {
    let p = required_path(&q)?;
    blocking(move || {
        if !p.is_dir() {
            return Err(ApiError::not_found("Folder no longer exists"));
        }
        Ok(Json(json!({ "sig": dir_signature(&p) })))
    })
    .await
}

// ---------------------------------------------------------------------------
// Address bar completion and tree
// ---------------------------------------------------------------------------

pub async fn complete(Query(q): Query<PathQuery>) -> ApiResult<Json<Value>> {
    let raw = q.path.unwrap_or_default();
    blocking(move || {
        let t = raw.trim().trim_matches('"').to_string();
        let split = t.rfind(['\\', '/']);
        let Some(i) = split else { return Ok(Json(json!({ "items": [] }))) };
        let (dir, prefix) = (&t[..=i], t[i + 1..].to_lowercase());
        let Ok(rd) = list_dir(&typed_path(dir)).map(|(_, rd)| rd) else { return Ok(Json(json!({ "items": [] }))) };
        let mut items: Vec<(String, String)> = rd
            .flatten()
            .filter(|e| e.metadata().map(|m| m.is_dir()).unwrap_or(false) || fs::metadata(e.path()).map(|m| m.is_dir()).unwrap_or(false))
            .map(|e| e.file_name().to_string_lossy().to_string())
            .filter(|n| n.to_lowercase().starts_with(&prefix))
            .map(|n| (format!("{dir}{n}"), n))
            .collect();
        items.sort_by(|a, b| a.1.to_lowercase().cmp(&b.1.to_lowercase()));
        let list: Vec<Value> = items.into_iter().take(12).map(|(p, n)| json!({ "name": n, "path": p })).collect();
        Ok(Json(json!({ "items": list })))
    })
    .await
}

/// Child folders only, used by the sidebar tree and breadcrumb menus.
pub async fn subdirs(Query(q): Query<PathQuery>) -> ApiResult<Json<Value>> {
    let p = required_path(&q)?;
    blocking(move || {
        let rd = fs::read_dir(&p).map_err(|e| io_err("Cannot open folder", e))?;
        let mut dirs: Vec<Entry> = Vec::new();
        for item in rd.flatten() {
            let Ok(md) = item.metadata() else { continue };
            let name = item.file_name().to_string_lossy().to_string();
            let entry = entry_for(&item.path(), name, &md);
            if entry.is_dir { dirs.push(entry); }
        }
        dirs.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
        let list: Vec<Value> = dirs
            .iter()
            .take(2000)
            .map(|d| {
                // Peek one level down so the tree shows an arrow only when it is useful.
                let has_children = fs::read_dir(&d.path)
                    .map(|rd| rd.flatten().take(400).any(|e| fs::metadata(e.path()).map(|m| m.is_dir()).unwrap_or(false)))
                    .unwrap_or(false);
                json!({ "name": d.name, "path": d.path, "hidden": d.hidden, "hasChildren": has_children })
            })
            .collect();
        Ok(Json(json!({ "dirs": list })))
    })
    .await
}

// ---------------------------------------------------------------------------
// Settings (one JSON document)
// ---------------------------------------------------------------------------

pub async fn get_settings(State(st): State<St>) -> ApiResult<Json<Value>> {
    db(&st, |c| {
        let raw: Option<String> = c
            .query_row("SELECT value FROM kv WHERE key = 'settings'", [], |r| r.get(0))
            .ok();
        let v: Value = raw.and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_else(|| json!({}));
        Ok(Json(json!({ "settings": v })))
    })
    .await
}

/// Replaces the keys that are sent and keeps the others: every window saves its own changes.
fn merge_settings(c: &rusqlite::Connection, patch: serde_json::Map<String, Value>) -> ApiResult<()> {
    let tx = rusqlite::Transaction::new_unchecked(c, rusqlite::TransactionBehavior::Immediate)?;
    let raw: Option<String> = tx.query_row("SELECT value FROM kv WHERE key = 'settings'", [], |r| r.get(0)).ok();
    let mut all: serde_json::Map<String, Value> = raw.and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
    all.extend(patch);
    let text = Value::Object(all).to_string();
    if text.len() > 1_000_000 {
        return Err(ApiError::bad("Settings are too large"));
    }
    tx.execute(
            "INSERT INTO kv (key, value) VALUES ('settings', ?1) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![text],
    )?;
    tx.commit()?;
    Ok(())
}

pub async fn put_settings(State(st): State<St>, Json(v): Json<serde_json::Map<String, Value>>) -> ApiResult<Json<Value>> {
    let ui = st.clone();
    db(&st, move |c| {
        merge_settings(c, v)?;
        ui.tell_ui(UiEvent::SettingsChanged);
        Ok(Json(json!({ "ok": true })))
    })
    .await
}

#[cfg(test)]
mod settings_tests {
    use super::*;

    #[test]
    fn windows_do_not_overwrite_each_other() {
        let c = rusqlite::Connection::open_in_memory().unwrap();
        init_db(&c).unwrap();
        let obj = |v: Value| v.as_object().unwrap().clone();
        merge_settings(&c, obj(json!({ "tabs": ["a"], "theme": "dark" }))).is_ok().then_some(()).expect("saved");
        merge_settings(&c, obj(json!({ "theme": "light" }))).is_ok().then_some(()).expect("saved");
        let raw: String = c.query_row("SELECT value FROM kv WHERE key = 'settings'", [], |r| r.get(0)).unwrap();
        assert_eq!(serde_json::from_str::<Value>(&raw).unwrap(), json!({ "tabs": ["a"], "theme": "light" }));
    }
}

// ---------------------------------------------------------------------------
// Labels
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
pub struct LabelReq {
    paths: Vec<String>,
    /// `""` clears the colour label; omit to leave it unchanged.
    color: Option<String>,
    star: Option<bool>,
}

pub async fn set_labels(State(st): State<St>, Json(req): Json<LabelReq>) -> ApiResult<Json<Value>> {
    if let Some(c) = &req.color {
        if c.len() > 16 || !c.chars().all(|ch| ch.is_ascii_alphanumeric()) {
            return Err(ApiError::bad("Invalid label"));
        }
    }
    db(&st, move |c| {
        for path in &req.paths {
            let p = display_path(&norm_path(path));
            let key = key_of(&p);
            let (cur_color, cur_star): (Option<String>, bool) = c
                .query_row("SELECT color, star FROM labels WHERE path_lower = ?1", params![key], |r| {
                    Ok((r.get(0)?, r.get::<_, i64>(1)? != 0))
                })
                .unwrap_or((None, false));
            let color = match &req.color {
                Some(s) if s.is_empty() => None,
                Some(s) => Some(s.clone()),
                None => cur_color,
            };
            let star = req.star.unwrap_or(cur_star);
            if color.is_none() && !star {
                c.execute("DELETE FROM labels WHERE path_lower = ?1", params![key])?;
            } else {
                let parent = parent_of(&p).map(|x| key_of(&x)).unwrap_or_default();
                c.execute(
                    "INSERT INTO labels (path, path_lower, parent_lower, color, star) VALUES (?1, ?2, ?3, ?4, ?5)
                     ON CONFLICT(path_lower) DO UPDATE SET color = excluded.color, star = excluded.star",
                    params![p, key, parent, color, star as i64],
                )?;
            }
        }
        Ok(Json(json!({ "ok": true })))
    })
    .await
}

fn below(conn: &Connection, path: &str, sql: &str) {
    let k = key_of(path);
    let (lo, hi) = prefix_range(&with_sep(&k));
    let _ = conn.execute(&format!("{sql} WHERE path_lower = ?1 OR (path_lower >= ?2 AND path_lower < ?3)"), params![k, lo, hi]);
}

/// Labels follow files that are deleted, moved or renamed through the app.
pub fn labels_deleted(conn: &Connection, path: &str) { below(conn, path, "DELETE FROM labels") }

pub fn labels_moved(conn: &Connection, from: &str, to: &str) {
    if from == to { return; }
    let (fk, tk) = (key_of(from), key_of(to));
    if fk != tk { labels_deleted(conn, to); }
    let (lo, hi) = prefix_range(&with_sep(&fk));
    let rows: Vec<(String, String)> = conn
        .prepare("SELECT path, path_lower FROM labels WHERE path_lower = ?1 OR (path_lower >= ?2 AND path_lower < ?3)")
        .and_then(|mut s| s.query_map(params![fk, lo, hi], |r| Ok((r.get(0)?, r.get(1)?))).map(|r| r.flatten().collect()))
        .unwrap_or_default();
    for (path, key) in rows {
        let tail: String = path.chars().skip(from.chars().count()).collect();
        let new = format!("{to}{tail}");
        let parent = parent_of(&new).map(|p| key_of(&p)).unwrap_or_default();
        let _ = conn.execute("UPDATE labels SET path = ?1, path_lower = ?2, parent_lower = ?3 WHERE path_lower = ?4", params![new, key_of(&new), parent, key]);
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn labels_follow_moves() {
        let c = Connection::open_in_memory().unwrap();
        init_db(&c).unwrap();
        for p in ["C:\\A\\Été", "C:\\A\\Été\\x.txt", "C:\\A\\Été2"] {
            c.execute("INSERT INTO labels (path, path_lower, parent_lower, color) VALUES (?1, ?2, '', 'red')", params![p, key_of(p)]).unwrap();
        }
        labels_moved(&c, "C:\\A\\Été", "D:\\B");
        let all: Vec<(String, String)> = c.prepare("SELECT path, parent_lower FROM labels ORDER BY path").unwrap().query_map([], |r| Ok((r.get(0)?, r.get(1)?))).unwrap().flatten().collect();
        assert_eq!(all[0].0, "C:\\A\\Été2");
        assert_eq!(all[1], ("D:\\B".into(), "d:\\".into()));
        assert_eq!(all[2], ("D:\\B\\x.txt".into(), "d:\\b".into()));
        labels_deleted(&c, "d:\\b");
        assert_eq!(c.query_row("SELECT COUNT(*) FROM labels", [], |r| r.get::<_, i64>(0)).unwrap(), 1);
    }
}

#[cfg(all(test, windows))]
mod junction_tests {
    use super::*;
    use std::process::Command;

    fn run(program: &str, args: &[&str]) {
        let out = Command::new(program).args(args).output().unwrap();
        assert!(out.status.success(), "{program} {args:?}: {}", String::from_utf8_lossy(&out.stdout));
    }

    #[test]
    fn compatibility_junctions_are_hidden_and_followed() {
        let root = std::env::temp_dir().join(format!("rsx-junction-{}", std::process::id()));
        let (target, link) = (root.join("Roaming"), root.join("Application Data"));
        fs::create_dir_all(target.join("inside")).unwrap();
        let (t, l) = (target.to_str().unwrap(), link.to_str().unwrap());
        run("cmd", &["/c", "mklink", "/J", l, t]);
        run("attrib", &["+h", "+s", l, "/L"]);
        run("icacls", &[l, "/deny", "*S-1-1-0:(RD)", "/L"]);

        let denied = fs::read_dir(&link).is_err();
        let entry = entry_for(&link, "Application Data".into(), &fs::symlink_metadata(&link).unwrap());
        let listed = list_dir(&link).map(|(p, rd)| (p, rd.count()));

        run("icacls", &[l, "/remove:d", "*S-1-1-0", "/L"]);
        fs::remove_dir(&link).unwrap();
        fs::remove_dir_all(&root).unwrap();

        assert!(denied, "the junction should refuse to be listed");
        assert!(entry.hidden && entry.is_dir && entry.link);
        let (path, count) = listed.unwrap();
        assert_eq!((path, count), (target, 1));
    }

    #[test]
    fn typed_paths_expand_variables() {
        let windows = std::env::var("SystemRoot").unwrap();
        assert_eq!(typed_path("\"%systemroot%\\System32\""), PathBuf::from(format!("{windows}\\System32")));
        assert_eq!(typed_path("C:\\100% %nope_rsx%"), PathBuf::from("C:\\100% %nope_rsx%"));
        assert_eq!(typed_path("%x %SystemRoot%"), PathBuf::from(format!("%x {windows}")));
    }
}
