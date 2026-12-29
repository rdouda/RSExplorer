//! The native side: a borderless window around the web UI, the tray icon and the global hotkey.
//!
//! Windows still provides everything one expects from a window. The left, right and bottom
//! edges are real resize borders, the title area is a native caption (`app-region: drag` in
//! CSS), so snapping, double-click to maximise and Win+arrow keys all work.

use crate::{app, common::*, sys};
use serde_json::{json, Value};
use std::{
    path::PathBuf,
    sync::atomic::Ordering,
    time::{Duration, Instant},
};
use tao::{
    dpi::{LogicalSize, PhysicalPosition, PhysicalSize},
    event::{Event, StartCause, WindowEvent},
    event_loop::{ControlFlow, EventLoop, EventLoopBuilder},
    platform::windows::{EventLoopBuilderExtWindows, IconExtWindows, WindowBuilderExtWindows, WindowExtWindows},
    window::{Icon, ResizeDirection, Theme, Window, WindowBuilder},
};
use tray_icon::{menu::{Menu, MenuEvent, MenuItem, PredefinedMenuItem}, MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use webview2_com::{take_pwstr, Microsoft::Web::WebView2::Win32::{ICoreWebView2File, ICoreWebView2WebMessageReceivedEventArgs2}, ContainsFullScreenElementChangedEventHandler, WebMessageReceivedEventHandler};
use windows::{
    core::{Interface, PWSTR},
    Win32::UI::{
        Input::KeyboardAndMouse::{RegisterHotKey, UnregisterHotKey, MOD_ALT, MOD_CONTROL, MOD_NOREPEAT, VK_SPACE},
        WindowsAndMessaging::{MSG, WM_HOTKEY},
    },
};
use wry::{MemoryUsageLevel, NewWindowResponse, WebContext, WebView, WebViewBuilder, WebViewBuilderExtWindows, WebViewExtWindows};

const HOTKEY: i32 = 0x5253;

struct Shell {
    st: St,
    window: Window,
    view: WebView,
    tray: Option<TrayIcon>,
    close_to_tray: bool,
    hotkey: bool,
    /// Commands for a page that has not loaded yet.
    ready: bool,
    waiting: Vec<Value>,
    was_max: bool,
}

fn setting(st: &St, key: &str) -> Value {
    open_db(&st.db_path).ok()
        .and_then(|c| c.query_row("SELECT value FROM kv WHERE key = 'settings'", [], |r| r.get::<_, String>(0)).ok())
        .and_then(|s| serde_json::from_str::<Value>(&s).ok()).map(|v| v[key].clone()).unwrap_or(Value::Null)
}

fn icon() -> Option<Icon> { Icon::from_resource(1, None).ok() }

impl Shell {
    fn page(&mut self, msg: Value) {
        if !self.ready { self.waiting.push(msg); return; }
        let _ = self.view.evaluate_script(&format!("window.__native && window.__native({msg})"));
    }

    fn show(&mut self) {
        let _ = self.view.set_memory_usage_level(MemoryUsageLevel::Normal);
        let _ = self.view.set_visible(true);
        self.window.set_visible(true);
        if self.window.is_minimized() { self.window.set_minimized(false); }
        self.window.set_focus();
        let _ = self.view.focus();
    }

    fn hide(&mut self) {
        self.save_place();
        self.window.set_visible(false);
        let _ = self.view.set_visible(false);
        let _ = self.view.set_memory_usage_level(MemoryUsageLevel::Low);
    }

    fn save_place(&self) {
        if self.window.is_minimized() || !self.window.is_visible() { return; }
        let file = self.st.data_dir.join("window.json");
        let mut v: Value = std::fs::read_to_string(&file).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_else(|| json!({}));
        v["max"] = json!(self.window.is_maximized());
        // The size before maximising is the one worth restoring.
        if !self.window.is_maximized() {
            if let Ok(p) = self.window.outer_position() { v["x"] = json!(p.x); v["y"] = json!(p.y); }
            let s = self.window.inner_size();
            v["w"] = json!(s.width); v["h"] = json!(s.height);
        }
        let _ = std::fs::write(file, v.to_string());
    }

    fn set_tray(&mut self, on: bool) {
        self.close_to_tray = on;
        if !on { self.tray = None; return; }
        if self.tray.is_some() { return; }
        let menu = Menu::new();
        let items = [MenuItem::with_id("open", "Open RSExplorer", true, None), MenuItem::with_id("search", "Search this PC\tCtrl+Alt+Space", true, None), MenuItem::with_id("quit", "Quit", true, None)];
        let _ = menu.append_items(&[&items[0], &items[1], &PredefinedMenuItem::separator(), &items[2]]);
        let ico = tray_icon::Icon::from_resource(1, Some((32, 32))).ok();
        let mut b = TrayIconBuilder::new().with_menu(Box::new(menu)).with_menu_on_left_click(false).with_tooltip("RSExplorer");
        if let Some(i) = ico { b = b.with_icon(i); }
        self.tray = b.build().ok();
    }

    fn set_hotkey(&mut self, on: bool) {
        if on == self.hotkey { return; }
        unsafe {
            if on { self.hotkey = RegisterHotKey(None, HOTKEY, MOD_CONTROL | MOD_ALT | MOD_NOREPEAT, VK_SPACE.0 as u32).is_ok(); }
            else { let _ = UnregisterHotKey(None, HOTKEY); self.hotkey = false; }
        }
    }

    fn quit(&mut self) -> ! {
        self.save_place();
        self.window.set_visible(false);
        self.tray = None;
        self.st.idx.stop.store(true, Ordering::SeqCst);
        self.st.idx.save();
        let _ = std::fs::remove_file(self.st.data_dir.join("app.json"));
        std::process::exit(0);
    }

    /// Commands sent by the page (`native()` in `static/js/lib/native.js`).
    fn command(&mut self, raw: &str) {
        let Ok(m) = serde_json::from_str::<Value>(raw) else { return };
        let paths = || -> Vec<PathBuf> { m["paths"].as_array().into_iter().flatten().filter_map(|p| p.as_str()).map(PathBuf::from).collect() };
        match m["cmd"].as_str().unwrap_or("") {
            "ready" => {
                self.ready = true;
                for w in std::mem::take(&mut self.waiting) { self.page(w); }
                let max = self.window.is_maximized();
                self.page(json!({ "type": "max", "on": max }));
            }
            "min" => self.window.set_minimized(true),
            "max" => self.window.set_maximized(!self.window.is_maximized()),
            "close" => if self.close_to_tray { self.hide() } else { self.quit() },
            "quit" => self.quit(),
            "resize" => {
                let dir = match m["edge"].as_str() { Some("nw") => ResizeDirection::NorthWest, Some("ne") => ResizeDirection::NorthEast, _ => ResizeDirection::North };
                let _ = self.window.drag_resize_window(dir);
            }
            "drag" => {
                let done = sys::drag_out(self.window.hwnd(), &paths());
                self.page(json!({ "type": "dragEnd", "dropped": done }));
            }
            "menu" => { sys::shell_menu(self.window.hwnd(), &paths()); self.page(json!({ "type": "menuDone" })); }
            "tray" => self.set_tray(m["on"].as_bool().unwrap_or(true)),
            "hotkey" => {
                self.set_hotkey(m["on"].as_bool().unwrap_or(true));
                let ok = self.hotkey;
                self.page(json!({ "type": "hotkey", "on": ok }));
            }
            "look" => {
                let dark = m["dark"].as_bool().unwrap_or(false);
                self.window.set_theme(Some(if dark { Theme::Dark } else { Theme::Light }));
                self.window.set_background_color(Some(backdrop(dark)));
            }
            _ => {}
        }
    }
}

fn backdrop(dark: bool) -> (u8, u8, u8, u8) { if dark { (13, 15, 20, 255) } else { (232, 235, 241, 255) } }

pub fn run(st: St, url: String, args: app::Args, rt: tokio::runtime::Runtime, lock: app::Instance) -> ! {
    let mut b = EventLoopBuilder::<UiEvent>::with_user_event();
    let hot = std::sync::Arc::new(std::sync::Mutex::new(None::<tao::event_loop::EventLoopProxy<UiEvent>>));
    let hot2 = hot.clone();
    b.with_msg_hook(move |m| {
        let m = unsafe { &*(m as *const MSG) };
        if m.message == WM_HOTKEY && m.wParam.0 as i32 == HOTKEY {
            if let Some(p) = hot2.lock().unwrap().as_ref() { let _ = p.send_event(UiEvent::Search); }
            return true;
        }
        false
    });
    let el: EventLoop<UiEvent> = b.build();
    let proxy = el.create_proxy();
    *hot.lock().unwrap() = Some(proxy.clone());
    {
        let p = std::sync::Mutex::new(proxy.clone());
        let _ = st.ui.set(Box::new(move |e| { let _ = p.lock().unwrap().send_event(e); }));
        let p = std::sync::Mutex::new(proxy.clone());
        MenuEvent::set_event_handler(Some(std::sync::Arc::new(move |e: MenuEvent| {
            let _ = p.lock().unwrap().send_event(match e.id.0.as_str() { "quit" => UiEvent::Quit, "search" => UiEvent::Search, _ => UiEvent::Show(None) });
        })));
        let p = std::sync::Mutex::new(proxy.clone());
        TrayIconEvent::set_event_handler(Some(move |e| if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = e {
            let _ = p.lock().unwrap().send_event(UiEvent::Show(None));
        }));
    }

    /* window */
    let place: Value = std::fs::read_to_string(st.data_dir.join("window.json")).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or(Value::Null);
    let mut wb = WindowBuilder::new().with_title("RSExplorer").with_visible(false).with_decorations(false).with_undecorated_shadow(true)
        .with_window_icon(icon()).with_min_inner_size(LogicalSize::new(720.0, 460.0)).with_inner_size(LogicalSize::new(1320.0, 840.0));
    if let (Some(w), Some(h)) = (place["w"].as_u64(), place["h"].as_u64()) { wb = wb.with_inner_size(PhysicalSize::new(w as u32, h as u32)); }
    if let (Some(x), Some(y)) = (place["x"].as_i64(), place["y"].as_i64()) {
        // Only if that spot still exists (a monitor may have been unplugged).
        let seen = el.available_monitors().any(|m| {
            let (p, s) = (m.position(), m.size());
            x + 80 >= p.x as i64 && y >= p.y as i64 - 10 && x + 80 < p.x as i64 + s.width as i64 && y + 40 < p.y as i64 + s.height as i64
        });
        if seen { wb = wb.with_position(PhysicalPosition::new(x as i32, y as i32)); }
    }
    let window = match wb.build(&el) { Ok(w) => w, Err(e) => { app::fatal(&e.to_string()); std::process::exit(1) } };
    let dark = match setting(&st, "theme").as_str() { Some("dark") => true, Some("light") => false, _ => window.theme() == Theme::Dark };
    window.set_background_color(Some(backdrop(dark)));

    /* web view */
    let mut ctx = WebContext::new(Some(st.data_dir.join("webview")));
    let origin = url.split("/?").next().unwrap_or("").to_string();
    let (p_ipc, o_nav) = (proxy.clone(), origin.clone());
    let external = |u: &str| if u.starts_with("http://") || u.starts_with("https://") || u.starts_with("mailto:") { let _ = sys::open_url(u); };
    let built = WebViewBuilder::new_with_web_context(&mut ctx)
        .with_background_color(backdrop(dark))
        .with_autoplay(true)
        .with_hotkeys_zoom(false)
        .with_browser_accelerator_keys(cfg!(debug_assertions))
        .with_default_context_menus(false)
        .with_devtools(cfg!(debug_assertions))
        .with_ipc_handler(move |r| { let _ = p_ipc.send_event(UiEvent::Page(r.body().clone())); })
        // The window only ever shows the app; links go to the browser.
        .with_navigation_handler(move |u| { let own = u.starts_with(&o_nav) || u == "about:blank"; if !own { external(&u); } own })
        .with_new_window_req_handler(move |u, _| { external(&u); NewWindowResponse::Deny })
        .with_url(&url)
        .build(&window);
    let view = match built {
        Ok(v) => v,
        Err(e) => { app::fatal(&format!("The Microsoft Edge WebView2 runtime is missing or damaged. Install it from microsoft.com and try again.\n\n{e}")); std::process::exit(1) }
    };
    listen(&view, proxy.clone());

    let on = |k: &str| setting(&st, k).as_bool().unwrap_or(true);
    let (tray, hotkey) = (on("closeToTray"), on("hotkey"));
    let mut sh = Shell { st, window, view, tray: None, close_to_tray: tray, hotkey: false, ready: false, waiting: vec![], was_max: false };
    sh.set_tray(tray || args.hidden);
    sh.close_to_tray = tray;
    sh.set_hotkey(hotkey);
    if place["max"].as_bool() == Some(true) { sh.window.set_maximized(true); }
    if let Some(p) = args.path { sh.page(json!({ "type": "open", "path": p })); }

    // The page asks to be shown once it has drawn; this is only the fallback.
    let mut pending_show = (!args.hidden).then(|| Instant::now() + Duration::from_millis(2500));

    el.run(move |event, _, flow| {
        let _keep = (&rt, &lock, &ctx);
        *flow = match pending_show { Some(t) => ControlFlow::WaitUntil(t), None => ControlFlow::Wait };
        match event {
            Event::NewEvents(StartCause::ResumeTimeReached { .. }) => if pending_show.take().is_some() { sh.show(); },
            Event::UserEvent(e) => match e {
                UiEvent::Page(m) => {
                    if m.contains("\"ready\"") && pending_show.take().is_some() { sh.show(); }
                    sh.command(&m);
                }
                UiEvent::Show(p) => { pending_show = None; sh.show(); if let Some(p) = p { sh.page(json!({ "type": "open", "path": p })); } }
                UiEvent::Search => { pending_show = None; sh.show(); sh.page(json!({ "type": "search" })); }
                UiEvent::Dropped(to, paths) => sh.page(json!({ "type": "dropped", "to": to, "paths": paths })),
                UiEvent::FullScreen(on) => sh.window.set_fullscreen(on.then_some(tao::window::Fullscreen::Borderless(None))),
                UiEvent::Quit => sh.quit(),
            },
            Event::WindowEvent { event, .. } => match event {
                WindowEvent::CloseRequested => if sh.close_to_tray { sh.hide() } else { sh.quit() },
                WindowEvent::Resized(_) => {
                    let max = sh.window.is_maximized();
                    if max != sh.was_max { sh.was_max = max; sh.page(json!({ "type": "max", "on": max })); }
                }
                WindowEvent::Focused(true) => { let _ = sh.view.focus(); }
                _ => {}
            },
            Event::LoopDestroyed => sh.quit(),
            _ => {}
        }
    })
}

/// A web page only sees the bytes of a dropped file. WebView2 can also say where the file is,
/// which turns a slow "upload" into a normal move or copy.
fn listen(view: &WebView, proxy: tao::event_loop::EventLoopProxy<UiEvent>) {
    let mut token = 0i64;
    let p2 = proxy.clone();
    let handler = WebMessageReceivedEventHandler::create(Box::new(move |_, args| {
        let Some(args) = args else { return Ok(()) };
        unsafe {
            let mut s = PWSTR::null();
            args.TryGetWebMessageAsString(&mut s)?;
            let msg = take_pwstr(s);
            let Some(to) = msg.strip_prefix("drop:") else { return Ok(()) };
            let objects = args.cast::<ICoreWebView2WebMessageReceivedEventArgs2>()?.AdditionalObjects()?;
            let mut n = 0u32;
            objects.Count(&mut n)?;
            let mut paths = Vec::new();
            for i in 0..n {
                let Ok(f) = objects.GetValueAtIndex(i).and_then(|o| o.cast::<ICoreWebView2File>()) else { continue };
                let mut p = PWSTR::null();
                if f.Path(&mut p).is_ok() { let p = take_pwstr(p); if !p.is_empty() { paths.push(p); } }
            }
            let _ = proxy.send_event(UiEvent::Dropped(to.to_string(), paths));
        }
        Ok(())
    }));
    unsafe { let _ = view.webview().add_WebMessageReceived(&handler, &mut token); }

    // A video that goes full screen should fill the monitor, not just the window.
    let handler = ContainsFullScreenElementChangedEventHandler::create(Box::new(move |v, _| {
        let mut on = Default::default();
        if let Some(v) = v { unsafe { v.ContainsFullScreenElement(&mut on)?; } }
        let _ = p2.send_event(UiEvent::FullScreen(on.as_bool()));
        Ok(())
    }));
    unsafe { let _ = view.webview().add_ContainsFullScreenElementChanged(&handler, &mut token); }
}
