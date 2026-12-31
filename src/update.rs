//! Updates from GitHub Releases: look, download, check, and hand over to the installer.
//!
//! Only an installed copy looks by itself. It asks GitHub for the newest release a few times a
//! day and sends nothing about the user or the PC. The installer runs only if its SHA-256 is the
//! one GitHub lists for that release. It goes in while the app is out of the way, in the tray or
//! on quitting, and the next window tells what changed.

use crate::common::*;
use axum::{extract::State, response::Json};
use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{atomic::{AtomicBool, Ordering}, Mutex},
    time::Duration,
};

const REPO: &str = "rdouda/RSExplorer";
const ASSET: &str = "RSExplorer-Setup.exe";
const CURRENT: &str = env!("CARGO_PKG_VERSION");
const EVERY: u64 = 6 * 3600;
/// The installer is about 11 MB; anything far beyond that is not ours.
const MAX_SIZE: u64 = 200 << 20;

/// Debug builds can be pointed at a test server.
fn test_server() -> Option<String> { if cfg!(debug_assertions) { std::env::var("RSX_UPDATE_SERVER").ok() } else { None } }

#[derive(Clone, Copy, Default, PartialEq, Debug, Serialize)]
#[serde(rename_all = "lowercase")]
enum Phase { #[default] Idle, Checking, Downloading, Current, Ready, Failed }

#[derive(Clone)]
struct Setup { file: PathBuf, sha256: String }

#[derive(Clone, Default)]
struct Status { phase: Phase, version: Option<String>, error: Option<String>, checked: u64, notes: String, setup: Option<Setup> }

#[derive(Default)]
pub struct Updater { status: Mutex<Status>, busy: AtomicBool }

impl Updater {
    fn get(&self) -> Status { self.status.lock().unwrap_or_else(|e| e.into_inner()).clone() }
    fn set(&self, st: &St, f: impl FnOnce(&mut Status)) {
        f(&mut self.status.lock().unwrap_or_else(|e| e.into_inner()));
        st.tell_ui(UiEvent::UpdateChanged);
    }
}

/* ------------------------------------ versions ---------------------------------- */

/// `v1.2.3` or `1.2.3`. Anything else, such as a beta, is not offered.
fn version(s: &str) -> Option<[u32; 3]> {
    let mut it = s.strip_prefix('v').unwrap_or(s).split('.').map(|p| p.parse::<u32>().ok());
    let v = [it.next()??, it.next()??, it.next()??];
    it.next().is_none().then_some(v)
}
fn newer(a: &str, than: &str) -> bool { matches!((version(a), version(than)), (Some(a), Some(b)) if a > b) }

#[derive(Debug, PartialEq)]
struct Release { version: String, url: String, sha256: String, size: u64, notes: String }

/// What GitHub says about the newest release; `None` when it is not newer than `current`.
fn read_release(v: &Value, current: &str, downloads: &str) -> Result<Option<Release>, String> {
    let tag = v["tag_name"].as_str().unwrap_or("");
    if !newer(tag, current) { return Ok(None); }
    let asset = v["assets"].as_array().into_iter().flatten().find(|a| a["name"] == ASSET).ok_or("The new release has no installer yet")?;
    let url = asset["browser_download_url"].as_str().unwrap_or("");
    let sha = asset["digest"].as_str().and_then(|d| d.strip_prefix("sha256:")).unwrap_or("").to_ascii_lowercase();
    let size = asset["size"].as_u64().unwrap_or(0);
    if !url.starts_with(downloads) || sha.len() != 64 || !sha.bytes().all(|b| b.is_ascii_hexdigit()) || size == 0 || size > MAX_SIZE {
        return Err("The new release could not be verified".into());
    }
    Ok(Some(Release { version: tag.trim_start_matches('v').to_string(), url: url.to_string(), sha256: sha, size, notes: v["body"].as_str().unwrap_or("").chars().take(20_000).collect() }))
}

/* ------------------------------------ download ---------------------------------- */

fn agent(body: Duration) -> ureq::Agent {
    use ureq::tls::{RootCerts, TlsConfig, TlsProvider};
    ureq::Agent::config_builder()
        .tls_config(TlsConfig::builder().provider(TlsProvider::NativeTls).root_certs(RootCerts::PlatformVerifier).build())
        .https_only(test_server().is_none())
        .user_agent("RSExplorer")
        .timeout_connect(Some(Duration::from_secs(20)))
        .timeout_recv_response(Some(Duration::from_secs(30)))
        .timeout_recv_body(Some(body))
        .build().into()
}

fn latest() -> Result<Option<Release>, String> {
    let (api, downloads) = match test_server() {
        Some(s) => (format!("{s}/latest"), format!("{s}/")),
        None => (format!("https://api.github.com/repos/{REPO}/releases/latest"), format!("https://github.com/{REPO}/releases/download/")),
    };
    let mut res = match agent(Duration::from_secs(30)).get(&api).header("Accept", "application/vnd.github+json").call() {
        Ok(r) => r,
        Err(ureq::Error::StatusCode(404)) => return Ok(None), // nothing released yet
        Err(ureq::Error::StatusCode(c)) => return Err(format!("GitHub answered with error {c}. Try again later.")),
        Err(_) => return Err("GitHub could not be reached. Check the internet connection.".into()),
    };
    let text = res.body_mut().with_config().limit(4 << 20).read_to_string().map_err(|e| e.to_string())?;
    read_release(&serde_json::from_str(&text).map_err(|e| e.to_string())?, CURRENT, &downloads)
}

fn sha_of(file: &Path) -> std::io::Result<String> {
    let mut f = fs::File::open(file)?;
    let mut h = Sha256::new();
    std::io::copy(&mut f, &mut h)?;
    Ok(h.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

fn fetch(r: &Release, dir: &Path) -> Result<Setup, String> {
    let err = |e: std::io::Error| format!("The update could not be saved: {e}");
    fs::create_dir_all(dir).map_err(err)?;
    let file = dir.join(format!("RSExplorer-Setup-{}.exe", r.version));
    let setup = Setup { file: file.clone(), sha256: r.sha256.clone() };
    if sha_of(&file).is_ok_and(|s| s == r.sha256) { return Ok(setup); }

    let part = file.with_extension("part");
    let mut res = agent(Duration::from_secs(1800)).get(&r.url).call().map_err(|e| format!("The update could not be downloaded: {e}"))?;
    let mut out = fs::File::create(&part).map_err(err)?;
    let copied = std::io::copy(&mut res.body_mut().as_reader().take(r.size + 1), &mut out).and_then(|n| out.flush().map(|_| n));
    drop(out);
    let good = match copied { Ok(n) => n == r.size && sha_of(&part).is_ok_and(|s| s == r.sha256), Err(_) => false };
    if !good {
        let _ = fs::remove_file(&part);
        return Err(match copied { Err(e) => format!("The download was interrupted: {e}"), Ok(_) => "The download was damaged, so it was thrown away".into() });
    }
    fs::rename(&part, &file).map_err(err)?;
    Ok(setup)
}

/* -------------------------------------- flow ------------------------------------ */

fn folder(st: &AppState) -> PathBuf { st.data_dir.join("update") }
fn news_file(st: &AppState) -> PathBuf { folder(st).join("news.json") }
/// Holds the version that was last handed to the installer.
fn tried_file(st: &AppState) -> PathBuf { folder(st).join("tried.txt") }
fn tried(st: &AppState) -> Option<String> { fs::read_to_string(tried_file(st)).ok() }

/// Only a copy put there by the installer can be replaced by it.
fn installed() -> bool {
    #[cfg(windows)]
    {
        let Ok(exe) = std::env::current_exe() else { return false };
        crate::app::integration::installed_at().is_some_and(|d| exe.parent().is_some_and(|p| key_of(&display_path(p)) == key_of(&display_path(&d))))
    }
    #[cfg(not(windows))]
    false
}

fn check(st: &St) {
    let up = &st.update;
    if up.busy.swap(true, Ordering::SeqCst) { return; }
    let before = up.get();
    up.set(st, |s| { s.phase = Phase::Checking; s.error = None; });
    let result = latest().and_then(|r| match r {
        None => Ok(None),
        Some(r) => {
            up.set(st, |s| { s.phase = Phase::Downloading; s.version = Some(r.version.clone()); });
            fetch(&r, &folder(st)).map(|f| Some((r.version, r.notes, f)))
        }
    });
    up.set(st, |s| {
        s.checked = now_secs();
        match result {
            Ok(Some((v, notes, f))) => { s.phase = Phase::Ready; s.version = Some(v); s.notes = notes; s.setup = Some(f); }
            Ok(None) => { s.phase = Phase::Current; s.version = None; s.setup = None; }
            // Offline for a moment: what was downloaded before is still good.
            Err(_) if before.setup.is_some() => { s.phase = Phase::Ready; s.version = before.version; }
            Err(e) => { s.phase = Phase::Failed; s.error = Some(e); }
        }
    });
    up.busy.store(false, Ordering::SeqCst);
}

fn automatic(st: &AppState) -> bool { setting(&st.db_path, "autoUpdate").as_bool().unwrap_or(true) }

/// Looks for updates in the background, starting a minute after the app.
pub fn start(st: St) {
    if !installed() && test_server().is_none() { return; }
    let tick = Duration::from_secs(if test_server().is_some() { 2 } else { 60 });
    let _ = std::thread::Builder::new().name("update".into()).spawn(move || {
        // Installers of versions that are in place by now.
        for f in fs::read_dir(folder(&st)).into_iter().flatten().flatten() {
            let name = f.file_name().to_string_lossy().to_string();
            let old = name.strip_prefix("RSExplorer-Setup-").and_then(|n| n.strip_suffix(".exe")).is_some_and(|v| !newer(v, CURRENT));
            if old || name.ends_with(".part") { let _ = fs::remove_file(f.path()); }
        }
        std::thread::sleep(tick);
        loop {
            if automatic(&st) && now_secs().saturating_sub(st.update.get().checked) >= EVERY { check(&st); }
            // The window knows whether now is a good time.
            if wanted(&st) { st.tell_ui(UiEvent::UpdateIfIdle); }
            std::thread::sleep(tick);
        }
    });
}

/// An update is ready to go in by itself. One that failed before is left to the button in Settings.
fn wanted(st: &AppState) -> bool {
    let s = st.update.get();
    s.setup.is_some() && automatic(st) && s.version != tried(st)
}

/// What to do after the installer has closed this app and replaced it.
#[derive(PartialEq)]
enum Then { Open, Tray, Nothing }

fn install(st: &AppState, then: Then) -> Result<(), String> {
    let s = st.update.get();
    let (Some(setup), Some(v)) = (s.setup, s.version) else { return Err("There is no update to install".into()) };
    if sha_of(&setup.file).ok().as_ref() != Some(&setup.sha256) { return Err("The downloaded update is damaged. Check for updates again.".into()); }
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let dir = exe.parent().ok_or("The app's folder was not found")?;
    let _ = fs::write(tried_file(st), &v);
    let _ = fs::write(news_file(st), json!({ "version": v, "notes": s.notes, "seen": false }).to_string());
    let mut c = std::process::Command::new(&setup.file);
    c.arg("--silent").arg("--update").arg(format!("--dir={}", dir.display())).current_dir(folder(st));
    match then { Then::Open => {} Then::Tray => { c.arg("--hidden"); } Then::Nothing => { c.arg("--no-launch"); } }
    c.spawn().map(|_| ()).map_err(|e| format!("The update could not be started: {e}"))
}

#[cfg(windows)]
pub fn install_on_quit(st: &AppState) { if wanted(st) && !st.jobs.running() { let _ = install(st, Then::Nothing); } }

/// Called while every window is in the tray and the player is empty.
#[cfg(windows)]
pub fn install_in_tray(st: &AppState) { if wanted(st) && !st.jobs.running() { let _ = install(st, Then::Tray); } }

/// What changed in the version that is running, if it came as an update.
fn news(st: &AppState) -> Option<Value> {
    let v: Value = serde_json::from_str(&fs::read_to_string(news_file(st)).ok()?).ok()?;
    (v["version"] == CURRENT).then_some(v)
}

/* ------------------------------------ endpoints --------------------------------- */

fn json_of(st: &AppState) -> Json<Value> {
    let s = st.update.get();
    let failed_before = s.phase == Phase::Ready && s.version.is_some() && tried(st) == s.version;
    Json(json!({ "supported": installed() || test_server().is_some(), "phase": s.phase, "version": s.version, "error": s.error, "checkedAt": s.checked, "failedBefore": failed_before, "news": news(st) }))
}

pub async fn status(State(st): State<St>) -> ApiResult<Json<Value>> { blocking(move || Ok(json_of(&st))).await }

pub async fn check_now(State(st): State<St>) -> ApiResult<Json<Value>> { blocking(move || { check(&st); Ok(json_of(&st)) }).await }

pub async fn seen(State(st): State<St>) -> ApiResult<Json<Value>> {
    blocking(move || {
        if let Some(mut n) = news(&st) { n["seen"] = json!(true); fs::write(news_file(&st), n.to_string())?; }
        Ok(json_of(&st))
    }).await
}

pub async fn install_now(State(st): State<St>) -> ApiResult<Json<Value>> {
    blocking(move || {
        if st.jobs.running() { return Err(ApiError::bad("Files are still being worked on. Update when that is done.")); }
        install(&st, Then::Open).map_err(ApiError::bad)?;
        Ok(Json(json!({ "ok": true })))
    }).await
}

#[cfg(test)]
mod tests {
    use super::*;

    const FROM: &str = "https://github.com/rdouda/RSExplorer/releases/download/";
    fn release(tag: &str, url: &str, digest: &str) -> Value {
        json!({ "tag_name": tag, "body": "- Faster", "assets": [{ "name": "notes.txt" }, { "name": ASSET, "browser_download_url": url, "digest": digest, "size": 5 }] })
    }

    #[test]
    fn versions_compare_as_numbers() {
        assert!(newer("v1.0.10", "1.0.9") && newer("2.0.0", "1.9.9"));
        assert!(!newer("v1.0.3", "1.0.3") && !newer("1.0.2", "1.0.3"));
        for odd in ["", "v1", "1.0", "1.0.4-beta", "1.0.4.1", "latest"] { assert!(!newer(odd, "1.0.3"), "{odd}"); }
    }

    #[test]
    fn only_a_verifiable_installer_is_accepted() {
        let (url, sha) = (format!("{FROM}v1.1.0/{ASSET}"), format!("sha256:{}", "a".repeat(64)));
        let ok = read_release(&release("v1.1.0", &url, &sha), "1.0.3", FROM).unwrap().unwrap();
        assert_eq!((ok.version.as_str(), ok.size, ok.notes.as_str()), ("1.1.0", 5, "- Faster"));
        assert_eq!(read_release(&release("v1.0.3", &url, &sha), "1.0.3", FROM), Ok(None));
        assert!(read_release(&release("v1.1.0", "https://example.com/x.exe", &sha), "1.0.3", FROM).is_err());
        assert!(read_release(&release("v1.1.0", &url, ""), "1.0.3", FROM).is_err());
        assert!(read_release(&json!({ "tag_name": "v1.1.0", "assets": [] }), "1.0.3", FROM).is_err());
    }
}
