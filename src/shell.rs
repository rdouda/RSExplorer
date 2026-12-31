//! The native side: a borderless window around the web UI, the tray icon and the global hotkey.
//!
//! Windows still provides everything one expects from a window. The left, right and bottom
//! edges are real resize borders, the title area is a native caption (`app-region: drag` in
//! CSS), so snapping, double-click to maximise and Win+arrow keys all work.
//!
//! Every window is its own web view on the one server. The first in the list is the one whose
//! tabs are restored at the next start.

use crate::{app, common::*, sys};
use serde_json::{json, Value};
use std::{
    path::PathBuf,
    sync::{atomic::{AtomicBool, Ordering}, Mutex, OnceLock},
    time::{Duration, Instant},
};
use tao::{
    dpi::{LogicalSize, PhysicalPosition, PhysicalSize},
    event::{Event, StartCause, WindowEvent},
    event_loop::{ControlFlow, EventLoop, EventLoopBuilder, EventLoopProxy, EventLoopWindowTarget},
    platform::windows::{EventLoopBuilderExtWindows, IconExtWindows, WindowBuilderExtWindows, WindowExtWindows},
    window::{Icon, ResizeDirection, Theme, Window, WindowBuilder},
};
use tray_icon::{menu::{Menu, MenuEvent, MenuItem, PredefinedMenuItem}, MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use webview2_com::{take_pwstr, Microsoft::Web::WebView2::Win32::{ICoreWebView2File, ICoreWebView2WebMessageReceivedEventArgs2}, ContainsFullScreenElementChangedEventHandler, WebMessageReceivedEventHandler};
use windows::{
    core::{Interface, PWSTR},
    Win32::{
        Foundation::{LPARAM, LRESULT, POINT, WPARAM},
        UI::{
            Input::KeyboardAndMouse::*,
            WindowsAndMessaging::{CallNextHookEx, GetAncestor, GetForegroundWindow, GetMessageW, WindowFromPoint, GA_ROOT, SetWindowsHookExW, HC_ACTION, KBDLLHOOKSTRUCT, MSG, WH_KEYBOARD_LL, WM_HOTKEY, WM_KEYDOWN, WM_KEYUP, WM_SYSKEYDOWN, WM_SYSKEYUP},
        },
    },
};
use wry::{MemoryUsageLevel, NewWindowResponse, WebContext, WebView, WebViewBuilder, WebViewBuilderExtWindows, WebViewExtWindows};

const HOTKEY: i32 = 0x5253;
/// Size of the Win+E launcher.
const QUICK: (f64, f64) = (660.0, 480.0);

/* -------------------------------------- Win+E ------------------------------------ */

// The registry entry for Win+E is not honoured on every build of Windows, so while RSExplorer
// runs and is the folder program, it also takes the key itself.
static WIN_E: AtomicBool = AtomicBool::new(false);
static WIN_E_HELD: AtomicBool = AtomicBool::new(false);
static WIN_E_TO: OnceLock<Mutex<EventLoopProxy<UiEvent>>> = OnceLock::new();

fn down(k: VIRTUAL_KEY) -> bool { unsafe { GetAsyncKeyState(k.0 as i32) < 0 } }

unsafe extern "system" fn keys(code: i32, w: WPARAM, l: LPARAM) -> LRESULT {
    if code == HC_ACTION as i32 && WIN_E.load(Ordering::Relaxed) {
        let key = unsafe { &*(l.0 as *const KBDLLHOOKSTRUCT) };
        if key.vkCode == VK_E.0 as u32 {
            let msg = w.0 as u32;
            // The release belongs to us if the press did, whatever else is still held.
            if (msg == WM_KEYUP || msg == WM_SYSKEYUP) && WIN_E_HELD.swap(false, Ordering::Relaxed) { return LRESULT(1); }
            if (msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN) && (down(VK_LWIN) || down(VK_RWIN)) && !down(VK_CONTROL) && !down(VK_MENU) && !down(VK_SHIFT) {
                if !WIN_E_HELD.swap(true, Ordering::Relaxed) {
                    // An unused key in between, or releasing Win would open the Start menu.
                    let tap = |flags| INPUT { r#type: INPUT_KEYBOARD, Anonymous: INPUT_0 { ki: KEYBDINPUT { wVk: VIRTUAL_KEY(0xE8), dwFlags: flags, ..Default::default() } } };
                    unsafe { SendInput(&[tap(KEYBD_EVENT_FLAGS(0)), tap(KEYEVENTF_KEYUP)], std::mem::size_of::<INPUT>() as i32); }
                    if let Some(p) = WIN_E_TO.get() { let _ = p.lock().unwrap().send_event(UiEvent::Quick); }
                }
                return LRESULT(1);
            }
        }
    }
    unsafe { CallNextHookEx(None, code, w, l) }
}

/// The hook gets a thread of its own, so a busy window never delays anyone's typing.
fn watch_win_e(proxy: EventLoopProxy<UiEvent>) {
    let _ = WIN_E_TO.set(Mutex::new(proxy));
    std::thread::spawn(|| unsafe {
        if SetWindowsHookExW(WH_KEYBOARD_LL, Some(keys), None, 0).is_err() { return; }
        let mut m = MSG::default();
        while GetMessageW(&mut m, None, 0, 0).as_bool() {}
    });
}

fn refresh_win_e() { WIN_E.store(app::integration::current()["default"].as_bool().unwrap_or(false), Ordering::Relaxed); }

/* ------------------------------------- windows ----------------------------------- */

struct Win {
    id: u32,
    // Dropped before its window.
    view: WebView,
    window: Window,
    /// Commands for a page that has not loaded yet.
    ready: bool,
    waiting: Vec<Value>,
    was_max: bool,
    /// Sound or video is running, so a hidden window must be left awake.
    playing: bool,
    /// The player holds something, even if paused: a restart would lose it.
    queued: bool,
    /// The text editor holds changes that are not saved.
    editing: bool,
    /// The page asks to be shown once it has drawn; this is only the fallback.
    show_at: Option<Instant>,
}

impl Win {
    fn page(&mut self, msg: Value) {
        if !self.ready { self.waiting.push(msg); return; }
        let _ = self.view.evaluate_script(&format!("window.__native && window.__native({msg})"));
    }

    fn show(&mut self) {
        self.show_at = None;
        let _ = self.view.set_memory_usage_level(MemoryUsageLevel::Normal);
        let _ = self.view.set_visible(true);
        self.window.set_visible(true);
        if self.window.is_minimized() { self.window.set_minimized(false); }
        self.window.set_focus();
        let _ = self.view.focus();
    }

    fn hide(&mut self) {
        self.window.set_visible(false);
        let _ = self.view.set_visible(false);
        self.rest();
    }

    /// A window out of sight gives memory back, unless it is playing something.
    fn rest(&self) {
        let level = if self.playing || self.window.is_visible() { MemoryUsageLevel::Normal } else { MemoryUsageLevel::Low };
        let _ = self.view.set_memory_usage_level(level);
    }
}

struct Shell {
    st: St,
    wins: Vec<Win>,
    /// The Win+E launcher, made on first use and then kept hidden.
    quick: Option<Win>,
    /// When the launcher last appeared, and whether it has been in front since.
    quick_since: Instant,
    quick_front: bool,
    ctx: WebContext,
    url: String,
    proxy: EventLoopProxy<UiEvent>,
    tray: Option<TrayIcon>,
    close_to_tray: bool,
    hotkey: bool,
    next: u32,
    /// The window used last.
    last: u32,
}

fn setting(st: &St, key: &str) -> Value { crate::common::setting(&st.db_path, key) }

fn icon() -> Option<Icon> { Icon::from_resource(1, None).ok() }

impl Shell {
    fn index(&self, id: u32) -> Option<usize> { self.wins.iter().position(|w| w.id == id) }
    /// The window used last; there is always at least one.
    fn current(&self) -> usize { self.index(self.last).unwrap_or(0) }

    /// Creates a window, hidden until its page has drawn. `init` tells the page what to show.
    fn open_window(&mut self, target: &EventLoopWindowTarget<UiEvent>, size: Option<PhysicalSize<u32>>, at: Option<PhysicalPosition<i32>>, init: Option<Value>) -> Result<(), String> {
        let id = self.next;
        let mut wb = WindowBuilder::new().with_title("RSExplorer").with_visible(false).with_decorations(false).with_undecorated_shadow(true)
            .with_window_icon(icon()).with_min_inner_size(LogicalSize::new(720.0, 460.0)).with_inner_size(LogicalSize::new(1320.0, 840.0));
        if let Some(s) = size { wb = wb.with_inner_size(s); }
        if let Some(p) = at { wb = wb.with_position(p); }
        let window = wb.build(target).map_err(|e| e.to_string())?;
        let view = self.web_view(&window, id, init)?;

        self.next += 1;
        self.last = id;
        self.wins.push(Win { id, view, window, ready: false, waiting: vec![], was_max: false, playing: false, queued: false, editing: false, show_at: Some(Instant::now() + Duration::from_millis(2500)) });
        Ok(())
    }

    fn web_view(&mut self, window: &Window, id: u32, init: Option<Value>) -> Result<WebView, String> {
        let dark = match setting(&self.st, "theme").as_str() { Some("dark") => true, Some("light") => false, _ => window.theme() == Theme::Dark };
        window.set_background_color(Some(backdrop(dark)));

        let origin = self.url.split("/?").next().unwrap_or("").to_string();
        let p_ipc = self.proxy.clone();
        let external = |u: &str| if u.starts_with("http://") || u.starts_with("https://") || u.starts_with("mailto:") { let _ = sys::open_url(u); };
        let mut vb = WebViewBuilder::new_with_web_context(&mut self.ctx)
            .with_background_color(backdrop(dark))
            .with_autoplay(true)
            .with_hotkeys_zoom(false)
            .with_browser_accelerator_keys(cfg!(debug_assertions))
            .with_default_context_menus(false)
            .with_devtools(cfg!(debug_assertions))
            .with_ipc_handler(move |r| { let _ = p_ipc.send_event(UiEvent::Page(id, r.body().clone())); })
            // The window only ever shows the app; links go to the browser.
            .with_navigation_handler(move |u| { let own = u.starts_with(&origin) || u == "about:blank"; if !own { external(&u); } own })
            .with_new_window_req_handler(move |u, _| { external(&u); NewWindowResponse::Deny })
            .with_url(&self.url);
        if let Some(i) = init { vb = vb.with_initialization_script(format!("window.__init = {i};")); }
        let view = vb.build(window).map_err(|e| format!("The Microsoft Edge WebView2 runtime is missing or damaged. Install it from microsoft.com and try again.\n\n{e}"))?;
        listen(&view, id, self.proxy.clone());
        Ok(view)
    }

    /// The launcher: small, centred on the screen with the pointer, and above everything.
    fn toggle_quick(&mut self, target: &EventLoopWindowTarget<UiEvent>) {
        if self.quick.as_ref().is_some_and(|q| q.window.is_visible()) { self.hide_quick(); return; }
        let pointer = self.wins[0].window.cursor_position().ok();
        let monitor = target.available_monitors().find(|m| pointer.is_some_and(|c| {
            let (p, s) = (m.position(), m.size());
            c.x >= p.x as f64 && c.y >= p.y as f64 && c.x < (p.x + s.width as i32) as f64 && c.y < (p.y + s.height as i32) as f64
        })).or_else(|| target.primary_monitor());
        if self.quick.is_none() {
            if let Err(e) = self.open_quick(target) { eprintln!("RSExplorer: no launcher window: {e}"); return; }
        }
        let Some(q) = self.quick.as_mut() else { return };
        if let Some(m) = monitor {
            let (p, s, f) = (m.position(), m.size(), m.scale_factor());
            let size = PhysicalSize::new((QUICK.0 * f) as u32, (QUICK.1 * f) as u32);
            q.window.set_outer_position(PhysicalPosition::new(p.x + (s.width as i32 - size.width as i32) / 2, p.y + (s.height as i32 - size.height as i32) / 3));
            q.window.set_inner_size(size);
        }
        self.quick_since = Instant::now();
        self.quick_front = false;
        // A new one shows itself once its page has drawn.
        if q.ready { q.page(json!({ "type": "quickShow" })); q.show(); }
    }

    fn open_quick(&mut self, target: &EventLoopWindowTarget<UiEvent>) -> Result<(), String> {
        let window = WindowBuilder::new().with_title("RSExplorer").with_visible(false).with_decorations(false).with_undecorated_shadow(true)
            .with_resizable(false).with_always_on_top(true).with_skip_taskbar(true).with_window_icon(icon())
            .with_inner_size(LogicalSize::new(QUICK.0, QUICK.1)).build(target).map_err(|e| e.to_string())?;
        let id = self.next;
        let view = self.web_view(&window, id, Some(json!({ "quick": true })))?;
        self.next += 1;
        self.quick = Some(Win { id, view, window, ready: false, waiting: vec![], was_max: false, playing: false, queued: false, editing: false, show_at: Some(Instant::now() + Duration::from_millis(2500)) });
        Ok(())
    }

    fn hide_quick(&mut self) {
        if let Some(q) = self.quick.as_mut() { q.show_at = None; q.hide(); }
    }

    /// Puts the launcher away once another program is in front. The page's own `blur` cannot be
    /// used: focus also moves between the window and its web view while it opens.
    /// True while there is something left to watch.
    fn watch_quick(&mut self) -> bool {
        let Some(q) = self.quick.as_ref().filter(|q| q.window.is_visible()) else { return false };
        if unsafe { GetForegroundWindow() }.0 as isize == q.window.hwnd() as isize {
            self.quick_front = true;
        } else if self.quick_front && self.quick_since.elapsed() > Duration::from_millis(400) {
            self.hide_quick();
            return false;
        }
        true
    }

    /// Commands from the launcher's page.
    fn quick_command(&mut self, cmd: &str, m: &Value) {
        match cmd {
            "ready" => if let Some(q) = self.quick.as_mut() {
                q.ready = true;
                if q.show_at.is_some() { q.show(); }
            },
            "quickHide" => self.hide_quick(),
            "quickOpen" => {
                self.hide_quick();
                self.show();
                let i = self.current();
                if let Some(p) = m["path"].as_str() { self.wins[i].page(json!({ "type": "open", "path": p })); }
                if let Some(q) = m["search"].as_str() { self.wins[i].page(json!({ "type": "searchFor", "q": q })); }
            }
            _ => {}
        }
    }

    /// Another window beside the one in use, or with its tab strip under the pointer.
    fn another(&mut self, target: &EventLoopWindowTarget<UiEvent>, at: Option<PhysicalPosition<i32>>, what: Value) {
        let from = &self.wins[self.current()].window;
        let scale = from.scale_factor();
        let size = (!from.is_maximized()).then(|| from.inner_size());
        let at = at.map(|c| PhysicalPosition::new(c.x - (120.0 * scale) as i32, c.y - (18.0 * scale) as i32))
            .or_else(|| from.outer_position().ok().filter(|_| !from.is_maximized()).map(|p| PhysicalPosition::new(p.x + (32.0 * scale) as i32, p.y + (32.0 * scale) as i32)));
        let init = json!({ "secondary": true, "path": what["path"], "view": what["view"] });
        if let Err(e) = self.open_window(target, size, at, Some(init)) { eprintln!("RSExplorer: no new window: {e}"); }
    }

    fn show(&mut self) { let i = self.current(); self.wins[i].show(); }

    fn save_place(&self, i: usize) {
        let w = &self.wins[i].window;
        if w.is_minimized() || !w.is_visible() { return; }
        let file = self.st.data_dir.join("window.json");
        let mut v: Value = std::fs::read_to_string(&file).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_else(|| json!({}));
        v["max"] = json!(w.is_maximized());
        // The size before maximising is the one worth restoring.
        if !w.is_maximized() {
            if let Ok(p) = w.outer_position() { v["x"] = json!(p.x); v["y"] = json!(p.y); }
            let s = w.inner_size();
            v["w"] = json!(s.width); v["h"] = json!(s.height);
        }
        let _ = std::fs::write(file, v.to_string());
    }

    /// Close button or Alt+F4. Only the last window goes to the tray.
    fn close(&mut self, i: usize) {
        if self.wins[i].editing && (self.wins.len() > 1 || !self.close_to_tray) { self.unsaved(); return; }
        self.save_place(i);
        if self.wins.len() > 1 {
            self.wins.remove(i);
            if i == 0 { self.wins[0].page(json!({ "type": "primary" })); }
        } else if self.close_to_tray {
            self.wins[i].hide();
        } else {
            self.leave();
        }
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

    /// The user quits. An update that is ready goes in now, while nobody needs the app.
    fn leave(&mut self) {
        if self.unsaved() { return; }
        crate::update::install_on_quit(&self.st);
        self.quit();
    }

    /// Text that is not saved keeps the app open: its window comes up and asks.
    fn unsaved(&mut self) -> bool {
        let Some(i) = self.wins.iter().position(|w| w.editing) else { return false };
        self.last = self.wins[i].id;
        self.wins[i].show();
        self.wins[i].page(json!({ "type": "unsaved" }));
        true
    }

    fn quit(&mut self) -> ! {
        self.save_place(self.current());
        for w in &self.wins { w.window.set_visible(false); }
        self.tray = None;
        self.st.idx.stop.store(true, Ordering::SeqCst);
        self.st.idx.save();
        let _ = std::fs::remove_file(self.st.data_dir.join("app.json"));
        std::process::exit(0);
    }

    /// A tab was dragged and let go. On another of our windows it moves there; away from the
    /// tab strip it gets a window of its own, unless it is the only tab.
    fn drop_tab(&mut self, target: &EventLoopWindowTarget<UiEvent>, i: usize, m: &Value) {
        let from = &self.wins[i].window;
        let Ok(at) = from.cursor_position() else { return };
        let point = POINT { x: at.x as i32, y: at.y as i32 };
        // The window actually on top there, so one hidden behind another cannot take the tab.
        let top = unsafe { GetAncestor(WindowFromPoint(point), GA_ROOT) }.0 as isize;
        let over = self.wins.iter().position(|w| w.window.hwnd() as isize == top);
        let only = m["only"].as_bool().unwrap_or(false);
        let torn = json!({ "type": "tornOff", "id": m["id"] });
        match over {
            Some(to) if to != i => {
                let w = &mut self.wins[to];
                w.page(json!({ "type": "addTab", "path": m["path"], "view": m["view"] }));
                w.show();
                self.last = w.id;
                // A window left without tabs goes.
                if only { self.close(i) } else { self.wins[i].page(torn) }
            }
            _ => {
                let Ok(origin) = from.inner_position() else { return };
                let strip = m["strip"].as_f64().unwrap_or(48.0) * from.scale_factor();
                if only || (over == Some(i) && at.y - origin.y as f64 <= strip) { return; }
                self.last = self.wins[i].id;
                self.wins[i].page(torn);
                self.another(target, Some(PhysicalPosition::new(point.x, point.y)), m.clone());
            }
        }
    }

    /// Commands sent by the page (`native()` in `static/js/lib/native.js`).
    fn command(&mut self, target: &EventLoopWindowTarget<UiEvent>, id: u32, raw: &str) {
        let Ok(m) = serde_json::from_str::<Value>(raw) else { return };
        let cmd = m["cmd"].as_str().unwrap_or("");
        if self.quick.as_ref().is_some_and(|q| q.id == id) { self.quick_command(cmd, &m); return; }
        let Some(i) = self.index(id) else { return };
        let paths = || -> Vec<PathBuf> { m["paths"].as_array().into_iter().flatten().filter_map(|p| p.as_str()).map(PathBuf::from).collect() };
        let w = &mut self.wins[i];
        match cmd {
            "ready" => {
                w.ready = true;
                for msg in std::mem::take(&mut w.waiting) { w.page(msg); }
                let max = w.window.is_maximized();
                w.page(json!({ "type": "max", "on": max }));
            }
            "min" => w.window.set_minimized(true),
            "max" => w.window.set_maximized(!w.window.is_maximized()),
            "close" => self.close(i),
            "quit" => self.leave(),
            "newWindow" => { self.last = id; self.another(target, None, m.clone()); }
            "tearOff" => self.drop_tab(target, i, &m),
            "resize" => {
                let dir = match m["edge"].as_str() { Some("nw") => ResizeDirection::NorthWest, Some("ne") => ResizeDirection::NorthEast, _ => ResizeDirection::North };
                let _ = w.window.drag_resize_window(dir);
            }
            "drag" => {
                let done = sys::drag_out(w.window.hwnd(), &paths());
                w.page(json!({ "type": "dragEnd", "dropped": done }));
            }
            "menu" => { sys::shell_menu(w.window.hwnd(), &paths()); w.page(json!({ "type": "menuDone" })); }
            "playing" => { w.playing = m["on"].as_bool().unwrap_or(false); w.queued = m["queued"].as_bool().unwrap_or(false); w.rest(); }
            "editing" => w.editing = m["on"].as_bool().unwrap_or(false),
            "tray" => self.set_tray(m["on"].as_bool().unwrap_or(true)),
            "hotkey" => {
                self.set_hotkey(m["on"].as_bool().unwrap_or(true));
                let ok = self.hotkey;
                self.wins[i].page(json!({ "type": "hotkey", "on": ok }));
            }
            "look" => {
                let dark = m["dark"].as_bool().unwrap_or(false);
                w.window.set_theme(Some(if dark { Theme::Dark } else { Theme::Light }));
                w.window.set_background_color(Some(m["bg"].as_str().and_then(hex_color).unwrap_or(backdrop(dark))));
            }
            _ => {}
        }
    }
}

/// `#rrggbb`, as the page writes its colours.
fn hex_color(s: &str) -> Option<(u8, u8, u8, u8)> {
    let n = u32::from_str_radix(s.trim().strip_prefix('#').filter(|h| h.len() == 6)?, 16).ok()?;
    Some(((n >> 16) as u8, (n >> 8) as u8, n as u8, 255))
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
            let _ = p.lock().unwrap().send_event(match e.id.0.as_str() { "quit" => UiEvent::Leave, "search" => UiEvent::Search, _ => UiEvent::Show });
        })));
        let p = std::sync::Mutex::new(proxy.clone());
        TrayIconEvent::set_event_handler(Some(move |e| if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = e {
            let _ = p.lock().unwrap().send_event(UiEvent::Show);
        }));
    }

    refresh_win_e();
    watch_win_e(proxy.clone());

    let ctx = WebContext::new(Some(st.data_dir.join("webview")));
    let (tray, hotkey) = { let on = |k: &str| setting(&st, k).as_bool().unwrap_or(true); (on("closeToTray"), on("hotkey")) };
    let mut sh = Shell { st, wins: vec![], quick: None, quick_since: Instant::now(), quick_front: false, ctx, url, proxy, tray: None, close_to_tray: tray, hotkey: false, next: 1, last: 1 };

    let place: Value = std::fs::read_to_string(sh.st.data_dir.join("window.json")).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or(Value::Null);
    let size = place["w"].as_u64().zip(place["h"].as_u64()).map(|(w, h)| PhysicalSize::new(w as u32, h as u32));
    // Only if that spot still exists (a monitor may have been unplugged).
    let at = place["x"].as_i64().zip(place["y"].as_i64()).filter(|&(x, y)| el.available_monitors().any(|m| {
        let (p, s) = (m.position(), m.size());
        x + 80 >= p.x as i64 && y >= p.y as i64 - 10 && x + 80 < p.x as i64 + s.width as i64 && y + 40 < p.y as i64 + s.height as i64
    })).map(|(x, y)| PhysicalPosition::new(x as i32, y as i32));
    if let Err(e) = sh.open_window(&el, size, at, None) { app::fatal(&e); std::process::exit(1) }

    sh.set_tray(tray || args.hidden || args.quick);
    sh.close_to_tray = tray;
    sh.set_hotkey(hotkey);
    if place["max"].as_bool() == Some(true) { sh.wins[0].window.set_maximized(true); }
    if let Some(p) = args.path { sh.wins[0].page(json!({ "type": "open", "path": p })); }
    // Started by Win+E: only the launcher appears.
    if args.hidden || args.quick { sh.wins[0].show_at = None; }
    if args.quick { let _ = sh.proxy.send_event(UiEvent::Quick); }

    el.run(move |event, target, flow| {
        let _keep = (&rt, &lock);
        match event {
            Event::NewEvents(StartCause::ResumeTimeReached { .. }) => {
                let now = Instant::now();
                for w in sh.wins.iter_mut().chain(sh.quick.as_mut()) { if w.show_at.is_some_and(|t| t <= now) { w.show(); } }
            }
            Event::UserEvent(e) => match e {
                UiEvent::Page(id, m) => {
                    if m.contains("\"ready\"") { if let Some(i) = sh.index(id) { if sh.wins[i].show_at.is_some() { sh.wins[i].show(); } } }
                    sh.command(target, id, &m);
                }
                UiEvent::Show => sh.show(),
                UiEvent::Quick => sh.toggle_quick(target),
                UiEvent::Launch(Some(p)) => { sh.show(); let i = sh.current(); sh.wins[i].page(json!({ "type": "open", "path": p })); }
                // Started again: bring a window back from the tray, otherwise open one more.
                UiEvent::Launch(None) => if sh.wins.iter().any(|w| w.window.is_visible()) { sh.another(target, None, Value::Null) } else { sh.show() },
                UiEvent::Search => { sh.show(); let i = sh.current(); sh.wins[i].page(json!({ "type": "search" })); }
                UiEvent::Dropped(id, to, paths) => if let Some(i) = sh.index(id) { sh.wins[i].page(json!({ "type": "dropped", "to": to, "paths": paths })) },
                UiEvent::FullScreen(id, on) => if let Some(i) = sh.index(id) { sh.wins[i].window.set_fullscreen(on.then_some(tao::window::Fullscreen::Borderless(None))) },
                UiEvent::SettingsChanged => if sh.wins.len() > 1 { for w in &mut sh.wins { w.page(json!({ "type": "settings" })); } },
                UiEvent::IntegrationChanged => refresh_win_e(),
                UiEvent::UpdateChanged => for w in &mut sh.wins { w.page(json!({ "type": "update" })); },
                UiEvent::UpdateIfIdle => {
                    let away = sh.wins.iter().chain(sh.quick.as_ref()).all(|w| !w.window.is_visible() && !w.queued && !w.editing && w.show_at.is_none());
                    if away { crate::update::install_in_tray(&sh.st); }
                }
                UiEvent::Quit => if !sh.unsaved() { sh.quit() },
                UiEvent::Leave => sh.leave(),
            },
            Event::WindowEvent { window_id, event, .. } => {
                if sh.quick.as_ref().is_some_and(|q| q.window.id() == window_id) {
                    match event {
                        WindowEvent::CloseRequested => sh.hide_quick(),
                        WindowEvent::Focused(true) => if let Some(q) = &sh.quick { let _ = q.view.focus(); },
                        _ => {}
                    }
                    return;
                }
                let Some(i) = sh.wins.iter().position(|w| w.window.id() == window_id) else { return };
                match event {
                    WindowEvent::CloseRequested => sh.close(i),
                    WindowEvent::Resized(_) => {
                        let w = &mut sh.wins[i];
                        let max = w.window.is_maximized();
                        if max != w.was_max { w.was_max = max; w.page(json!({ "type": "max", "on": max })); }
                    }
                    WindowEvent::Focused(true) => { sh.last = sh.wins[i].id; let _ = sh.wins[i].view.focus(); }
                    _ => {}
                }
            }
            Event::LoopDestroyed => sh.quit(),
            _ => {}
        }
        let look = sh.watch_quick().then(|| Instant::now() + Duration::from_millis(100));
        *flow = match sh.wins.iter().chain(sh.quick.as_ref()).filter_map(|w| w.show_at).chain(look).min() { Some(t) => ControlFlow::WaitUntil(t), None => ControlFlow::Wait };
    })
}

/// A web page only sees the bytes of a dropped file. WebView2 can also say where the file is,
/// which turns a slow "upload" into a normal move or copy.
fn listen(view: &WebView, id: u32, proxy: EventLoopProxy<UiEvent>) {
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
            let _ = proxy.send_event(UiEvent::Dropped(id, to.to_string(), paths));
        }
        Ok(())
    }));
    unsafe { let _ = view.webview().add_WebMessageReceived(&handler, &mut token); }

    // A video that goes full screen should fill the monitor, not just the window.
    let handler = ContainsFullScreenElementChangedEventHandler::create(Box::new(move |v, _| {
        let mut on = Default::default();
        if let Some(v) = v { unsafe { v.ContainsFullScreenElement(&mut on)?; } }
        let _ = p2.send_event(UiEvent::FullScreen(id, on.as_bool()));
        Ok(())
    }));
    unsafe { let _ = view.webview().add_ContainsFullScreenElementChanged(&handler, &mut token); }
}
