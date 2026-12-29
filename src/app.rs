//! Things about the app itself: command line, single instance, and its place in Windows.

use crate::common::*;
use axum::{extract::State, response::Json};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    ffi::OsString,
    fs::File,
    io::{Read, Write},
    net::TcpStream,
    path::{Path, PathBuf},
    time::Duration,
};

/* ----------------------------------- command line -------------------------------- */

#[derive(Default, Debug, PartialEq)]
pub struct Args {
    /// A folder (or file) to show.
    pub path: Option<String>,
    /// A shell folder that only Windows can show, such as Control Panel or the Recycle Bin.
    pub foreign: Option<String>,
    /// Start in the tray, for "start with Windows".
    pub hidden: bool,
    /// Show the small launcher window: what Win+E runs.
    pub quick: bool,
    pub quit: bool,
    pub uninstall: bool,
    pub silent: bool,
    pub serve: bool,
    pub no_index: bool,
    pub port: Option<u16>,
}

impl Args {
    pub fn parse(it: impl Iterator<Item = OsString>) -> Args {
        let mut a = Args::default();
        for x in it {
            let s = x.to_string_lossy().to_string();
            match s.as_str() {
                "--hidden" => a.hidden = true,
                "--quick" => a.quick = true,
                "--quit" => a.quit = true,
                "--uninstall" => a.uninstall = true,
                "--silent" => a.silent = true,
                "--serve" => a.serve = true,
                "--no-index" => a.no_index = true,
                _ if s.starts_with("--port=") => a.port = s[7..].parse().ok(),
                _ if s.starts_with("--") => {}
                _ if foreign(&s).is_some() => a.foreign = foreign(&s),
                _ => {
                    // Windows passes `"C:\"` as `C:"` because the backslash escapes the quote.
                    let p = display_path(&norm_path(s.trim_end_matches('"')));
                    // "This PC" and other shell folders arrive as `::{GUID}`.
                    if !p.starts_with("::") && !p.is_empty() { a.path = Some(p); }
                }
            }
        }
        a
    }
}

const THIS_PC: &str = "::{20d04fe0-3aea-1069-a2d8-08002b30309d}";

/// What to give Windows Explorer for a folder that is not on disk. "This PC" is ours.
fn foreign(arg: &str) -> Option<String> {
    let low = arg.trim_end_matches('"').to_ascii_lowercase();
    if low == THIS_PC || low.strip_prefix("shell:") == Some(THIS_PC) { return None; }
    let arg = arg.trim_end_matches('"');
    if low.starts_with("::") { Some(format!("shell:{arg}")) } else { low.starts_with("shell:").then(|| arg.to_string()) }
}

/// RSExplorer is what opens folders, so it has to pass on the ones it cannot show.
#[cfg(windows)]
pub fn open_in_windows(dir: &Path, target: &str) {
    use std::os::windows::process::CommandExt;
    // Should Windows send the same folder straight back, stop instead of going round forever.
    let mark = dir.join("forwarded.txt");
    let recent = std::fs::metadata(&mark).and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok()).is_some_and(|age| age < Duration::from_secs(2));
    if recent && std::fs::read_to_string(&mark).is_ok_and(|s| s == target) { return; }
    let _ = std::fs::write(&mark, target);
    let windows = std::env::var_os("SystemRoot").map(PathBuf::from).unwrap_or_else(|| r"C:\Windows".into());
    let _ = std::process::Command::new(windows.join("explorer.exe")).raw_arg(format!("\"{target}\"")).spawn();
}

/* ---------------------------------- single instance ------------------------------ */

/// Held for as long as the app runs. The lock goes away with the process, even after a crash.
pub struct Instance { _lock: File, info: PathBuf }

impl Instance {
    pub fn claim(dir: &Path) -> Option<Instance> {
        let f = File::options().create(true).truncate(false).write(true).open(dir.join("app.lock")).ok()?;
        f.try_lock().ok()?;
        Some(Instance { _lock: f, info: dir.join("app.json") })
    }
    pub fn publish(&self, port: u16, token: &str) { let _ = std::fs::write(&self.info, json!({ "port": port, "token": token }).to_string()); }
}
impl Drop for Instance { fn drop(&mut self) { let _ = std::fs::remove_file(&self.info); } }

/// Passes a second launch on to the running app.
pub fn hand_over(dir: &Path, args: &Args) {
    // "Start with Windows" while already running: nothing to show.
    if args.hidden && !args.quit { return; }
    let (path, body) = if args.quit { ("/api/app/quit", json!({})) } else { ("/api/app/show", json!({ "path": args.path, "quick": args.quick })) };
    // The first instance may still be starting up.
    for _ in 0..40 {
        let info: Option<Value> = std::fs::read_to_string(dir.join("app.json")).ok().and_then(|s| serde_json::from_str(&s).ok());
        if let Some((port, token)) = info.as_ref().and_then(|i| Some((i["port"].as_u64()?, i["token"].as_str()?))) {
            #[cfg(windows)]
            unsafe {
                // Only the process the user just started may hand over the foreground.
                let _ = windows::Win32::UI::WindowsAndMessaging::AllowSetForegroundWindow(u32::MAX);
            }
            if post(port as u16, path, token, &body.to_string()) { return; }
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

fn post(port: u16, path: &str, token: &str, body: &str) -> bool {
    let Ok(mut s) = TcpStream::connect(("127.0.0.1", port)) else { return false };
    let _ = s.set_read_timeout(Some(Duration::from_secs(3)));
    let req = format!("POST {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-RSX-Token: {token}\r\nX-Requested-With: rsexplorer\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
    let mut head = [0u8; 12];
    s.write_all(req.as_bytes()).is_ok() && s.read_exact(&mut head).is_ok() && head.ends_with(b"200")
}

/// Removes the app: started from "Installed apps" in Windows Settings.
#[cfg(windows)]
pub fn uninstall(dir: &Path, silent: bool) {
    use std::os::windows::process::CommandExt;
    use windows::{core::{w, HSTRING}, Win32::UI::WindowsAndMessaging::*};
    let ask = |msg: &str, default_no: bool| silent || unsafe {
        MessageBoxW(None, &HSTRING::from(msg), w!("Uninstall RSExplorer"), MB_YESNO | MB_ICONQUESTION | if default_no { MB_DEFBUTTON2 } else { MB_DEFBUTTON1 }) == IDYES
    };
    if !ask("Remove RSExplorer from this PC?\n\nYour files stay as they are, and folders open in Windows Explorer again.", false) { return; }
    // Wait for a running copy to save and leave.
    let mut lock = Instance::claim(dir);
    if lock.is_none() {
        hand_over(dir, &Args { quit: true, ..Default::default() });
        for _ in 0..100 { lock = Instance::claim(dir); if lock.is_some() { break; } std::thread::sleep(Duration::from_millis(100)); }
    }
    let Ok(exe) = std::env::current_exe() else { return };
    integration::uninstall(&exe);
    let forget = !silent && ask("Also delete RSExplorer's settings, labels and search index?\n\nChoose No if you may install it again.", true);
    drop(lock);
    if forget { let _ = std::fs::remove_dir_all(dir); }
    // A program cannot delete itself while it runs, so a short command does it a moment later.
    // It removes this one file, and the folder only if nothing else is in it.
    if exe.file_name().is_some_and(|n| n.eq_ignore_ascii_case(integration::EXE)) {
        let folder = exe.parent().unwrap_or(&exe);
        let _ = std::process::Command::new("cmd").creation_flags(0x0800_0000).current_dir(std::env::temp_dir())
            .raw_arg(format!("/D /C \"ping -n 3 127.0.0.1 >nul & del /F /Q \"{}\" & rmdir \"{}\"\"", exe.display(), folder.display())).spawn();
    }
}

pub fn fatal(msg: &str) {
    eprintln!("RSExplorer could not start: {msg}");
    #[cfg(windows)]
    unsafe {
        use windows::{core::{w, HSTRING}, Win32::UI::WindowsAndMessaging::*};
        MessageBoxW(None, &HSTRING::from(msg), w!("RSExplorer could not start"), MB_OK | MB_ICONERROR);
    }
}

#[derive(Deserialize)]
pub struct ShowReq { path: Option<String>, #[serde(default)] quick: bool }
pub async fn show(State(st): State<St>, Json(r): Json<ShowReq>) -> Json<Value> { Json(json!({ "ok": st.tell_ui(if r.quick { UiEvent::Quick } else { UiEvent::Launch(r.path) }) })) }

pub async fn quit(State(st): State<St>) -> Json<Value> { Json(json!({ "ok": st.tell_ui(UiEvent::Quit) })) }

/* ------------------------------------ integration -------------------------------- */

pub async fn info(State(st): State<St>) -> ApiResult<Json<Value>> {
    let window = st.ui.get().is_some();
    blocking(move || Ok(Json(json!({ "version": env!("CARGO_PKG_VERSION"), "window": window, "integration": integration::current() })))).await
}

#[derive(Deserialize)]
pub struct IntegrationReq { key: String, on: bool }

pub async fn set_integration(State(st): State<St>, Json(r): Json<IntegrationReq>) -> ApiResult<Json<Value>> {
    blocking(move || {
        integration::set(&r.key, r.on).map_err(|e| ApiError::internal(format!("Windows did not accept the change: {e}")))?;
        st.tell_ui(UiEvent::IntegrationChanged);
        Ok(Json(json!({ "integration": integration::current() })))
    })
    .await
}

/// Per-user registry entries; no administrator rights, and all of them can be undone.
#[cfg(windows)]
pub mod integration {
    include!("integration.rs");
}

#[cfg(not(windows))]
pub mod integration {
    pub fn current() -> serde_json::Value { serde_json::json!({}) }
    pub fn set(_: &str, _: bool) -> std::io::Result<()> { Err(std::io::ErrorKind::Unsupported.into()) }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn p(v: &[&str]) -> Args { Args::parse(v.iter().map(OsString::from)) }

    #[cfg(windows)]
    #[test]
    fn arguments() {
        assert_eq!(p(&["C:\\Users\\me\\"]).path.as_deref(), Some("C:\\Users\\me"));
        assert_eq!(p(&["C:\""]).path.as_deref(), Some("C:\\"));
        assert_eq!(p(&["::{20D04FE0-3AEA-1069-A2D8-08002B30309D}"]).path, None);
        // "This PC" is ours; other shell folders go back to Windows.
        assert_eq!(p(&["::{20D04FE0-3AEA-1069-A2D8-08002B30309D}"]).foreign, None);
        assert_eq!(p(&["::{645FF040-5081-101B-9F08-00AA002F954E}"]).foreign.as_deref(), Some("shell:::{645FF040-5081-101B-9F08-00AA002F954E}"));
        assert_eq!(p(&["shell:RecycleBinFolder"]).foreign.as_deref(), Some("shell:RecycleBinFolder"));
        let a = p(&["--hidden", "--port=9000", "--unknown"]);
        assert!(a.hidden && a.port == Some(9000) && a.path.is_none());
    }

    #[test]
    fn only_one_instance() {
        let d = std::env::temp_dir().join(format!("rsx-lock-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        let a = Instance::claim(&d).unwrap();
        assert!(Instance::claim(&d).is_none());
        a.publish(1, "t");
        drop(a);
        assert!(!d.join("app.json").exists());
        assert!(Instance::claim(&d).is_some());
        let _ = std::fs::remove_dir_all(&d);
    }
}
