//! RSExplorer Setup: one file, per user, no administrator rights.
//!
//! `RSExplorer-Setup.exe`            shows the window
//! `RSExplorer-Setup.exe --silent`   installs with the defaults; also `--dir=<folder>`,
//!                                   `--no-default`, `--no-desktop`, `--startup`, `--no-launch`
//! `RSExplorer-Setup.exe --silent --update`  replaces the program and leaves every choice as it is;
//!                                   `--hidden` starts it in the tray afterwards
#![cfg_attr(windows, windows_subsystem = "windows")]

#[cfg(windows)]
#[path = "../../src/integration.rs"]
mod integration;

#[cfg(windows)]
fn main() { win::main() }
#[cfg(not(windows))]
fn main() { eprintln!("This installer is for Windows."); }

#[cfg(windows)]
mod win {
    use crate::integration::{self, EXE, UNINSTALL};
    use serde_json::{json, Value};
    use std::{io, path::{Path, PathBuf}, process::Command, time::Duration};
    use tao::{dpi::LogicalSize, event::{Event, StartCause, WindowEvent}, event_loop::{ControlFlow, EventLoopBuilder}, platform::windows::{IconExtWindows, WindowBuilderExtWindows}, window::{Icon, Theme, WindowBuilder}};
    use windows::{core::{Interface, HSTRING, w}, Win32::{System::Com::*, UI::{Shell::{IShellLinkW, ShellLink}, WindowsAndMessaging::*}}};
    use wry::{WebContext, WebViewBuilder, WebViewBuilderExtWindows};

    static APP: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/app.exe"));
    const VERSION: &str = env!("CARGO_PKG_VERSION");

    #[derive(Clone)]
    struct Options { dir: PathBuf, default: bool, desktop: bool, startup: bool, launch: bool, update: bool, hidden: bool }

    impl Options {
        fn new() -> Self {
            let base = std::env::var_os("LOCALAPPDATA").map(PathBuf::from).unwrap_or_else(|| ".".into());
            // Updating: stay where it was installed.
            let was = integration::installed_at();
            Options { dir: was.filter(|p| p.is_dir()).unwrap_or_else(|| base.join("Programs").join("RSExplorer")), default: true, desktop: true, startup: false, launch: true, update: false, hidden: false }
        }
    }

    fn shortcut(at: &Path, exe: &Path) -> windows::core::Result<()> {
        unsafe {
            let l: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER)?;
            l.SetPath(&HSTRING::from(exe))?;
            l.SetWorkingDirectory(&HSTRING::from(exe.parent().unwrap_or(exe)))?;
            l.SetDescription(w!("Browse, search and clean up your files"))?;
            l.cast::<IPersistFile>()?.Save(&HSTRING::from(at), true)
        }
    }

    /// Asks a running copy to close, then waits until its file can be replaced.
    fn make_room(exe: &Path) -> io::Result<()> {
        if !exe.exists() { return Ok(()); }
        let _ = Command::new(exe).arg("--quit").status();
        for _ in 0..80 {
            if std::fs::OpenOptions::new().write(true).open(exe).is_ok() { return Ok(()); }
            std::thread::sleep(Duration::from_millis(150));
        }
        Err(io::Error::other("RSExplorer is still running. Close it and try again."))
    }

    fn install(o: &Options) -> io::Result<()> {
        unsafe { let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED); }
        std::fs::create_dir_all(&o.dir)?;
        let exe = o.dir.join(EXE);
        make_room(&exe)?;
        let tmp = o.dir.join("RSExplorer.new");
        std::fs::write(&tmp, APP)?;
        std::fs::rename(&tmp, &exe)?;

        let size = APP.len() as u32 / 1024;
        if o.update {
            if integration::installed_at().is_some_and(|d| d == o.dir) {
                let (k, _) = winreg::RegKey::predef(winreg::enums::HKEY_CURRENT_USER).create_subkey(UNINSTALL)?;
                k.set_value("DisplayVersion", &VERSION)?;
                k.set_value("EstimatedSize", &size)?;
            }
            return Ok(());
        }

        let [start, desktop] = integration::shortcuts();
        if let Some(s) = start { shortcut(&s, &exe).map_err(io::Error::other)?; }
        if let Some(d) = desktop.filter(|_| o.desktop) { shortcut(&d, &exe).map_err(io::Error::other)?; }
        integration::apply("menu", true, &exe)?;
        integration::apply("default", o.default, &exe)?;
        integration::apply("startup", o.startup, &exe)?;

        let (k, _) = winreg::RegKey::predef(winreg::enums::HKEY_CURRENT_USER).create_subkey(UNINSTALL)?;
        let quoted = format!("\"{}\"", exe.display());
        for (n, v) in [
            ("DisplayName", "RSExplorer".to_string()), ("DisplayVersion", VERSION.into()), ("Publisher", "RSExplorer".into()), ("DisplayIcon", format!("{},0", exe.display())),
            ("InstallLocation", o.dir.display().to_string()), ("UninstallString", format!("{quoted} --uninstall")), ("QuietUninstallString", format!("{quoted} --uninstall --silent")),
        ] { k.set_value(n, &v)?; }
        for (n, v) in [("EstimatedSize", size), ("NoModify", 1), ("NoRepair", 1)] { k.set_value(n, &v)?; }
        Ok(())
    }

    fn launch(o: &Options) { let _ = Command::new(o.dir.join(EXE)).args(o.hidden.then_some("--hidden")).current_dir(&o.dir).spawn(); }
    fn message(text: &str) { unsafe { MessageBoxW(None, &HSTRING::from(text), w!("RSExplorer Setup"), MB_OK | MB_ICONERROR); } }

    pub fn main() {
        let mut o = Options::new();
        let mut silent = false;
        for a in std::env::args().skip(1) {
            match a.as_str() {
                "--silent" => silent = true, "--no-default" => o.default = false, "--no-desktop" => o.desktop = false, "--startup" => o.startup = true, "--no-launch" => o.launch = false, "--update" => o.update = true, "--hidden" => o.hidden = true,
                _ => if let Some(d) = a.strip_prefix("--dir=") { o.dir = d.into(); }
            }
        }
        if silent {
            match install(&o) {
                Ok(()) => if o.launch { launch(&o) },
                Err(e) => { let _ = std::fs::write(std::env::temp_dir().join("rsexplorer-setup.log"), e.to_string());
                    // The old version is still there and was closed for this.
                    if o.update && o.launch { launch(&o); }
                    std::process::exit(1)
                }
            }
            return;
        }
        window(o);
    }

    enum Ev { Page(String), Done(Result<(), String>) }

    fn window(o: Options) {
        let el = EventLoopBuilder::<Ev>::with_user_event().build();
        let size = LogicalSize::new(480.0, 520.0);
        let mut b = WindowBuilder::new().with_title("RSExplorer Setup").with_inner_size(size).with_resizable(false).with_decorations(false).with_undecorated_shadow(true)
            .with_visible(false).with_window_icon(Icon::from_resource(1, None).ok());
        if let Some(m) = el.primary_monitor() {
            let (p, s, f) = (m.position(), m.size(), m.scale_factor());
            b = b.with_position(tao::dpi::PhysicalPosition::new(p.x + (s.width as i32 - (size.width * f) as i32) / 2, p.y + (s.height as i32 - (size.height * f) as i32) / 2));
        }
        let win = match b.build(&el) { Ok(w) => w, Err(e) => return message(&e.to_string()) };
        let dark = win.theme() == Theme::Dark;
        let (px, updating) = (el.create_proxy(), o.dir.join(EXE).exists());
        let setup = json!({ "dark": dark, "version": VERSION, "dir": o.dir, "updating": updating });
        let html = include_str!("ui.html").replace("/*SETUP*/null", &setup.to_string());
        let mut ctx = WebContext::new(Some(std::env::temp_dir().join("rsexplorer-setup")));
        let view = WebViewBuilder::new_with_web_context(&mut ctx).with_html(html).with_default_context_menus(false).with_browser_accelerator_keys(false).with_hotkeys_zoom(false)
            .with_background_color(if dark { (19, 22, 28, 255) } else { (249, 250, 252, 255) })
            .with_ipc_handler(move |r| { let _ = px.send_event(Ev::Page(r.body().clone())); }).build(&win);
        let Ok(view) = view else {
            // Part of Windows 11, but it can be missing on older systems.
            return message("RSExplorer needs the Microsoft Edge WebView2 Runtime, which is missing on this PC. Install it from microsoft.com (search for \"WebView2 Runtime\"), then start this setup again.");
        };
        let proxy = el.create_proxy();
        let mut opts = o;
        let mut busy = false;
        el.run(move |e, _, flow| {
            let _keep = &ctx;
            *flow = ControlFlow::Wait;
            match e {
                Event::NewEvents(StartCause::Init) => {}
                Event::UserEvent(Ev::Page(m)) => {
                    let v: Value = serde_json::from_str(&m).unwrap_or_default();
                    match v["cmd"].as_str() {
                        Some("ready") => { win.set_visible(true); win.set_focus(); }
                        Some("close") if !busy => *flow = ControlFlow::Exit,
                        Some("launch") => { launch(&opts); *flow = ControlFlow::Exit; }
                        Some("install") if !busy => {
                            busy = true;
                            opts.default = v["default"].as_bool().unwrap_or(true);
                            opts.desktop = v["desktop"].as_bool().unwrap_or(true);
                            opts.startup = v["startup"].as_bool().unwrap_or(false);
                            let (o, p) = (opts.clone(), proxy.clone());
                            std::thread::spawn(move || { let r = install(&o).map_err(|e| e.to_string()); let _ = p.send_event(Ev::Done(r)); });
                        }
                        _ => {}
                    }
                }
                Event::UserEvent(Ev::Done(r)) => {
                    busy = false;
                    let _ = view.evaluate_script(&format!("done({})", match r { Ok(()) => json!({ "ok": true }), Err(e) => json!({ "error": e }) }));
                }
                Event::WindowEvent { event: WindowEvent::CloseRequested, .. } if !busy => *flow = ControlFlow::Exit,
                _ => {}
            }
        });
    }
}
