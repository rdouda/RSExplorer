//! The Recycle Bin: what is in it, putting things back, deleting them for good.

use crate::{common::*, sys};
use axum::{extract::State, response::Json};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{collections::HashSet, fs, io::Read, path::Path};
use trash::TrashItem;

#[cfg(any(windows, all(unix, not(target_os = "macos"))))]
use trash::os_limited as bin;

#[cfg(not(any(windows, all(unix, not(target_os = "macos")))))]
mod bin {
    use trash::{Error, TrashItem};
    fn no<T>() -> Result<T, Error> { Err(Error::Unknown { description: "not supported on this platform".into() }) }
    pub fn list() -> Result<Vec<TrashItem>, Error> { no() }
    pub fn restore_all(_: Vec<TrashItem>) -> Result<(), Error> { no() }
    pub fn purge_all(_: Vec<TrashItem>) -> Result<(), Error> { no() }
}

fn items() -> ApiResult<Vec<TrashItem>> { bin::list().map_err(|e| ApiError::internal(format!("The Recycle Bin could not be read: {e}"))) }

/// Beside every deleted `$R…` lies an `$I…` that starts with a version and the full size, each in
/// eight bytes. It is the only place that knows the size of a folder without measuring it.
fn info_size(head: &[u8]) -> Option<u64> {
    let version = u64::from_le_bytes(head.get(..8)?.try_into().ok()?);
    let size = i64::from_le_bytes(head.get(8..16)?.try_into().ok()?);
    if matches!(version, 1 | 2) { u64::try_from(size).ok() } else { None }
}

fn size_of(at: &Path, dir: bool, len: u64) -> Option<u64> {
    let noted = || {
        let info = at.with_file_name(at.file_name()?.to_str()?.strip_prefix("$R").map(|rest| format!("$I{rest}"))?);
        let mut head = [0u8; 16];
        fs::File::open(info).ok()?.read_exact(&mut head).ok()?;
        info_size(&head)
    };
    noted().or((!dir).then_some(len))
}

pub async fn list() -> ApiResult<Json<Value>> {
    blocking(|| {
        let mut all = items()?;
        all.sort_by_key(|i| std::cmp::Reverse(i.time_deleted));
        let list: Vec<Value> = all.iter().map(|i| {
            let at = Path::new(&i.id);
            let md = fs::symlink_metadata(at).ok();
            let dir = md.as_ref().is_some_and(|m| m.is_dir());
            let name = i.name.to_string_lossy();
            json!({
                "id": i.id.to_string_lossy(),
                "name": name,
                "ext": if dir { String::new() } else { Path::new(&*name).extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default() },
                "from": display_path(&i.original_parent),
                "deleted": i.time_deleted,
                "isDir": dir,
                "size": size_of(at, dir, md.map_or(0, |m| m.len())),
            })
        }).collect();
        Ok(Json(json!({ "items": list })))
    })
    .await
}

#[derive(Deserialize)]
pub struct PickReq { ids: Vec<String> }

/// Only what is really in the bin can be picked, so these requests never reach another file.
fn picked(ids: &[String]) -> ApiResult<Vec<TrashItem>> {
    let want: HashSet<&str> = ids.iter().map(String::as_str).collect();
    let found: Vec<TrashItem> = items()?.into_iter().filter(|i| want.contains(&*i.id.to_string_lossy())).collect();
    if found.is_empty() { return Err(ApiError::not_found("This is no longer in the Recycle Bin")); }
    Ok(found)
}

pub async fn restore(State(st): State<St>, Json(req): Json<PickReq>) -> ApiResult<Json<Value>> {
    blocking(move || {
        let (mut restored, mut errors) = (Vec::new(), Vec::new());
        // One by one: a file that is in the way must not hold back the others.
        for item in picked(&req.ids)? {
            let (path, name) = (item.original_path(), item.name.to_string_lossy().to_string());
            if fs::symlink_metadata(&path).is_ok() { errors.push(format!("“{name}” already exists in its old folder")); continue; }
            // The folder may be gone by now.
            let back = fs::create_dir_all(&item.original_parent).map_err(|e| e.to_string()).and_then(|()| bin::restore_all(vec![item]).map_err(|e| e.to_string()));
            match back { Ok(()) => restored.push(path), Err(e) => errors.push(format!("“{name}” could not be restored: {e}")) }
        }
        st.idx.touched(restored.iter().filter_map(|p| p.parent().map(Path::to_path_buf)));
        Ok(Json(json!({ "restored": restored.iter().map(|p| display_path(p)).collect::<Vec<_>>(), "errors": errors })))
    })
    .await
}

pub async fn purge(Json(req): Json<PickReq>) -> ApiResult<Json<Value>> {
    blocking(move || {
        let chosen = picked(&req.ids)?;
        let n = chosen.len();
        bin::purge_all(chosen).map_err(|e| ApiError::internal(format!("Not everything could be deleted: {e}")))?;
        Ok(Json(json!({ "deleted": n })))
    })
    .await
}

pub async fn empty() -> ApiResult<Json<Value>> {
    blocking(|| {
        if sys::recycle_bin().1 > 0 { sys::empty_recycle_bin().map_err(|e| ApiError::internal(format!("The Recycle Bin could not be emptied: {e}")))?; }
        Ok(Json(json!({ "ok": true })))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_size_windows_noted() {
        let head = |version: u64, size: i64| [version.to_le_bytes(), size.to_le_bytes()].concat();
        assert_eq!(info_size(&head(2, 5_000_000_000)), Some(5_000_000_000));
        assert_eq!(info_size(&head(1, 0)), Some(0));
        assert_eq!(info_size(&head(9, 10)), None);
        assert_eq!(info_size(&head(2, -1)), None);
        assert_eq!(info_size(&[0; 9]), None);
    }

    #[test]
    fn finds_the_note_beside_the_item() {
        let dir = std::env::temp_dir().join(format!("rsx-bin-{}", std::process::id()));
        fs::create_dir_all(dir.join("$RAB12")).unwrap();
        fs::write(dir.join("$IAB12"), [2u64.to_le_bytes(), 777u64.to_le_bytes()].concat()).unwrap();
        assert_eq!(size_of(&dir.join("$RAB12"), true, 0), Some(777));
        assert_eq!(size_of(&dir.join("$RNONE.txt"), false, 12), Some(12));
        assert_eq!(size_of(&dir.join("$RNONE"), true, 0), None);
        let _ = fs::remove_dir_all(&dir);
    }
}
