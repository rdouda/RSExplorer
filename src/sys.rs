//! Everything that talks to Windows directly. Other platforms get simple stand-ins.

#[derive(Clone, Debug, Default)]
pub struct Activity {
    pub idle_secs: u64,
    pub fullscreen: bool,
    pub on_battery: bool,
    pub battery_saver: bool,
}

#[derive(Clone, Debug)]
pub struct Drive {
    pub mount: String,
    pub total: u64,
    pub free: u64,
    /// Connected by USB or similar, so it may be unplugged.
    pub external: bool,
    pub spinning: bool,
}

#[cfg(windows)]
pub use win::*;

#[cfg(windows)]
mod win {
    use super::{Activity, Drive};
    use crate::fsindex::{CLOUD, HIDDEN};
    use std::{
        ffi::c_void,
        fs::Metadata,
        io,
        mem::{size_of, zeroed},
        os::windows::{ffi::OsStrExt, fs::MetadataExt},
        path::{Path, PathBuf},
    };
    use windows::{
        core::{Interface, HSTRING, PCWSTR},
        Win32::{
            Foundation::{CloseHandle, HANDLE, HGLOBAL, HWND, LPARAM, LRESULT, POINT, SIZE, WPARAM},
            Graphics::Gdi::{DeleteObject, GetDC, GetDIBits, GetObjectW, ReleaseDC, BITMAP, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, HGDIOBJ},
            Storage::FileSystem::*,
            System::{
                Com::{CoInitializeEx, IDataObject, COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE},
                DataExchange::{CloseClipboard, EmptyClipboard, GetClipboardData, IsClipboardFormatAvailable, OpenClipboard, RegisterClipboardFormatW, SetClipboardData},
                Ioctl::*,
                Memory::{GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock, GMEM_MOVEABLE},
                Ole::{DROPEFFECT, DROPEFFECT_COPY, DROPEFFECT_LINK, DROPEFFECT_MOVE},
                Power::{GetSystemPowerStatus, SYSTEM_POWER_STATUS},
                SystemInformation::GetTickCount,
                Threading::*,
                IO::DeviceIoControl,
            },
            UI::{
                Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO},
                Shell::{Common::ITEMIDLIST, *},
                WindowsAndMessaging::*,
            },
        },
    };

    fn wide(p: &Path) -> Vec<u16> { p.as_os_str().encode_wide().chain([0]).collect() }
    fn werr(e: windows::core::Error) -> io::Error { io::Error::from_raw_os_error(if e.code().0 as u32 >> 16 == 0x8007 { e.code().0 & 0xFFFF } else { e.code().0 }) }
    fn com() { unsafe { let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE); } }

    /// Runs shell code on its own thread: it needs COM, and it must not block a server worker.
    fn on_shell_thread<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> T {
        std::thread::spawn(move || { com(); f() }).join().unwrap_or_else(|e| std::panic::resume_unwind(e))
    }

    /* ------------------------------ load and priority ----------------------------- */

    pub fn activity() -> Activity {
        let mut a = Activity::default();
        unsafe {
            let mut li = LASTINPUTINFO { cbSize: size_of::<LASTINPUTINFO>() as u32, dwTime: 0 };
            if GetLastInputInfo(&mut li).as_bool() { a.idle_secs = (GetTickCount().wrapping_sub(li.dwTime) / 1000) as u64; }
            if let Ok(s) = SHQueryUserNotificationState() { a.fullscreen = s == QUNS_RUNNING_D3D_FULL_SCREEN || s == QUNS_PRESENTATION_MODE; }
            let mut p: SYSTEM_POWER_STATUS = zeroed();
            if GetSystemPowerStatus(&mut p).is_ok() { a.on_battery = p.ACLineStatus == 0; a.battery_saver = p.SystemStatusFlag == 1; }
        }
        a
    }

    pub fn lowest_priority() { unsafe { let _ = SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_LOWEST); } }

    /// Background mode also lowers disk priority, so other programs always go first.
    pub fn background(on: bool) {
        unsafe { let _ = SetThreadPriority(GetCurrentThread(), if on { THREAD_MODE_BACKGROUND_BEGIN } else { THREAD_MODE_BACKGROUND_END }); }
    }

    /* ----------------------------------- drives ----------------------------------- */

    fn storage_property<T>(mount: &str, id: STORAGE_PROPERTY_ID) -> Option<T> {
        let dev = HSTRING::from(format!("\\\\.\\{}", mount.trim_end_matches('\\')));
        unsafe {
            let h = CreateFileW(&dev, 0, FILE_SHARE_READ | FILE_SHARE_WRITE, None, OPEN_EXISTING, FILE_FLAGS_AND_ATTRIBUTES(0), None).ok()?;
            let q = STORAGE_PROPERTY_QUERY { PropertyId: id, QueryType: PropertyStandardQuery, ..zeroed() };
            let mut buf = [0u64; 128];
            let mut n = 0u32;
            let ok = DeviceIoControl(h, IOCTL_STORAGE_QUERY_PROPERTY, Some(&q as *const _ as *const c_void), size_of::<STORAGE_PROPERTY_QUERY>() as u32,
                Some(buf.as_mut_ptr() as *mut c_void), size_of::<[u64; 128]>() as u32, Some(&mut n), None).is_ok();
            let _ = CloseHandle(h);
            (ok && n as usize >= size_of::<T>()).then(|| std::ptr::read(buf.as_ptr() as *const T))
        }
    }

    /// One bit per drive letter in use. Asks no disk, so it can be read all the time.
    pub fn drive_letters() -> u32 { unsafe { GetLogicalDrives() } }

    pub fn fixed_drives() -> Vec<Drive> {
        let mask = unsafe { GetLogicalDrives() };
        let mut out = Vec::new();
        for i in 0..26u32 {
            if mask & (1 << i) == 0 { continue; }
            let mount = format!("{}:\\", (b'A' + i as u8) as char);
            let w = HSTRING::from(&mount);
            if unsafe { GetDriveTypeW(&w) } != 3 { continue; }
            let (mut total, mut free) = (0u64, 0u64);
            if unsafe { GetDiskFreeSpaceExW(&w, None, Some(&mut total), Some(&mut free)) }.is_err() || total == 0 { continue; }
            let external = storage_property::<STORAGE_DEVICE_DESCRIPTOR>(&mount, StorageDeviceProperty)
                .is_some_and(|d| d.BusType == BusTypeUsb || d.BusType == BusType1394 || d.BusType == BusTypeSd);
            let spinning = storage_property::<DEVICE_SEEK_PENALTY_DESCRIPTOR>(&mount, StorageDeviceSeekPenaltyProperty).is_some_and(|d| d.IncursSeekPenalty);
            out.push(Drive { mount, total, free, external, spinning });
        }
        out
    }

    pub fn attr_flags(md: &Metadata) -> u8 {
        let a = md.file_attributes();
        let mut f = 0;
        if a & 0x6 != 0 { f |= HIDDEN; }
        // OFFLINE, RECALL_ON_OPEN, RECALL_ON_DATA_ACCESS: the bytes live in the cloud.
        if !md.is_dir() && a & (0x1000 | 0x40000 | 0x400000) != 0 { f |= CLOUD; }
        f
    }
    pub fn is_dir_attr(md: &Metadata) -> bool { md.file_attributes() & 0x10 != 0 }

    /// Identifies the bytes behind a path, so hard links are not mistaken for copies.
    /// Swaps in a new file and keeps what belongs to the old one: permissions, attributes, dates.
    pub fn replace_file(old: &Path, new: &Path) -> io::Result<()> {
        // SAFETY: both strings end in zero and outlive the call.
        unsafe { ReplaceFileW(PCWSTR(wide(old).as_ptr()), PCWSTR(wide(new).as_ptr()), None, REPLACE_FILE_FLAGS(0), None, None) }.map_err(werr)
    }

    pub fn file_id(p: &Path) -> Option<(u32, u64)> {
        use std::os::windows::io::AsRawHandle;
        let f = std::fs::File::open(p).ok()?;
        unsafe {
            let mut i: BY_HANDLE_FILE_INFORMATION = zeroed();
            GetFileInformationByHandle(HANDLE(f.as_raw_handle()), &mut i).ok()?;
            Some((i.dwVolumeSerialNumber, (i.nFileIndexHigh as u64) << 32 | i.nFileIndexLow as u64))
        }
    }

    /// Calls `f` with the relative path of every change, or `None` when some were missed.
    /// Blocks until `f` returns false or the drive goes away.
    pub fn watch_changes(mount: &str, mut f: impl FnMut(Option<&str>) -> bool) -> io::Result<()> {
        unsafe {
            let h = CreateFileW(&HSTRING::from(mount), FILE_LIST_DIRECTORY.0, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, None,
                OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, None).map_err(werr)?;
            let mut buf = vec![0u32; 64 * 1024];
            let filter = FILE_NOTIFY_CHANGE_FILE_NAME | FILE_NOTIFY_CHANGE_DIR_NAME | FILE_NOTIFY_CHANGE_SIZE | FILE_NOTIFY_CHANGE_LAST_WRITE;
            let mut result = Ok(());
            'outer: loop {
                let mut n = 0u32;
                if let Err(e) = ReadDirectoryChangesW(h, buf.as_mut_ptr() as *mut c_void, (buf.len() * 4) as u32, true, filter, Some(&mut n), None, None) {
                    result = Err(werr(e));
                    break;
                }
                if n == 0 { if f(None) { continue } else { break } }
                let base = buf.as_ptr() as *const u8;
                let mut at = 0usize;
                loop {
                    let rec = base.add(at) as *const FILE_NOTIFY_INFORMATION;
                    let len = (*rec).FileNameLength as usize / 2;
                    let name = std::slice::from_raw_parts(std::ptr::addr_of!((*rec).FileName) as *const u16, len);
                    if !f(Some(&String::from_utf16_lossy(name))) { break 'outer; }
                    let next = (*rec).NextEntryOffset as usize;
                    if next == 0 { break; }
                    at += next;
                }
                // Let a burst pile up in the kernel buffer instead of waking for each file.
                std::thread::sleep(std::time::Duration::from_millis(250));
            }
            let _ = CloseHandle(h);
            result
        }
    }

    /* ----------------------------------- opening ---------------------------------- */

    /// Opens a file the way a double click in Windows would. `verb` can be "runas".
    pub fn shell_open(p: &Path, verb: Option<&str>) -> io::Result<()> {
        // Programs start in their own folder; a web address has none.
        let web = p.to_string_lossy().contains("://");
        let (file, dir) = (wide(p), if web { vec![0] } else { wide(p.parent().unwrap_or(p)) });
        let verb = verb.map(HSTRING::from);
        on_shell_thread(move || unsafe {
            let mut i = SHELLEXECUTEINFOW {
                cbSize: size_of::<SHELLEXECUTEINFOW>() as u32, fMask: SEE_MASK_NOASYNC, lpFile: PCWSTR(file.as_ptr()), lpDirectory: PCWSTR(dir.as_ptr()),
                lpVerb: verb.as_ref().map_or(PCWSTR::null(), |v| PCWSTR(v.as_ptr())), nShow: SW_SHOWNORMAL.0, ..Default::default()
            };
            ShellExecuteExW(&mut i).map_err(werr)
        })
    }

    /// Opens a web address in the default browser.
    pub fn open_url(url: &str) -> io::Result<()> { shell_open(Path::new(url), None) }

    pub fn open_with(p: &Path) {
        let file = wide(p);
        std::thread::spawn(move || unsafe {
            com();
            let i = OPENASINFO { pcszFile: PCWSTR(file.as_ptr()), pcszClass: PCWSTR::null(), oaifInFlags: OAIF_EXEC | OAIF_ALLOW_REGISTRATION };
            let _ = SHOpenWithDialog(None, &i);
        });
    }

    /* ---------------------------------- thumbnails -------------------------------- */

    /// The picture Windows itself would show: video frames, PDF pages, Office files, app icons.
    /// Title, artist and album as Windows reads them from a music or video file.
    pub fn media_tags(p: &Path) -> [Option<String>; 3] {
        use windows::{core::GUID, Win32::{Foundation::PROPERTYKEY, System::Com::CoTaskMemFree, UI::Shell::IShellItem2}};
        const SUMMARY: u128 = 0xF29F85E0_4FF9_1068_AB91_08002B27B3D9;
        const MUSIC: u128 = 0x56A3372E_CE9C_11D2_9F0E_006097C686F6;
        com();
        unsafe {
            let Ok(item) = SHCreateItemFromParsingName::<_, _, IShellItem2>(PCWSTR(wide(p).as_ptr()), None) else { return Default::default() };
            [(SUMMARY, 2), (MUSIC, 2), (MUSIC, 4)].map(|(set, pid)| {
                let text = item.GetString(&PROPERTYKEY { fmtid: GUID::from_u128(set), pid }).ok()?;
                let value = text.to_string().ok();
                CoTaskMemFree(Some(text.0 as *const _));
                value.filter(|v| !v.trim().is_empty())
            })
        }
    }

    pub fn shell_thumb(p: &Path, size: u32, icon_ok: bool) -> Option<image::RgbaImage> {
        com();
        unsafe {
            let f: IShellItemImageFactory = SHCreateItemFromParsingName(PCWSTR(wide(p).as_ptr()), None).ok()?;
            let flags = if icon_ok { SIIGBF_BIGGERSIZEOK } else { SIIGBF_THUMBNAILONLY | SIIGBF_BIGGERSIZEOK };
            let hbm = f.GetImage(SIZE { cx: size as i32, cy: size as i32 }, flags).ok()?;
            let mut bm: BITMAP = zeroed();
            GetObjectW(HGDIOBJ(hbm.0), size_of::<BITMAP>() as i32, Some(&mut bm as *mut _ as *mut c_void));
            let (w, h) = (bm.bmWidth, bm.bmHeight.abs());
            let mut out = None;
            if w > 0 && h > 0 && w <= 4096 && h <= 4096 {
                let mut bi = BITMAPINFO {
                    bmiHeader: BITMAPINFOHEADER { biSize: size_of::<BITMAPINFOHEADER>() as u32, biWidth: w, biHeight: -h, biPlanes: 1, biBitCount: 32, biCompression: BI_RGB.0, ..Default::default() },
                    ..Default::default()
                };
                let mut px = vec![0u8; (w * h * 4) as usize];
                let dc = GetDC(None);
                let lines = GetDIBits(dc, hbm, 0, h as u32, Some(px.as_mut_ptr() as *mut c_void), &mut bi, DIB_RGB_COLORS);
                ReleaseDC(None, dc);
                if lines == h {
                    let opaque = px.chunks_exact(4).all(|c| c[3] == 0);
                    for c in px.chunks_exact_mut(4) {
                        c.swap(0, 2);
                        if opaque { c[3] = 255 } else if c[3] != 0 && c[3] != 255 {
                            // The shell hands out premultiplied alpha.
                            for i in 0..3 { c[i] = (c[i] as u32 * 255 / c[3] as u32).min(255) as u8; }
                        }
                    }
                    out = image::RgbaImage::from_raw(w as u32, h as u32, px);
                }
            }
            let _ = DeleteObject(HGDIOBJ(hbm.0));
            out
        }
    }

    /* ---------------------------------- recycle bin ------------------------------- */

    /// (bytes, items) across all drives.
    pub fn recycle_bin() -> (u64, u64) {
        on_shell_thread(|| unsafe {
            let mut i = SHQUERYRBINFO { cbSize: size_of::<SHQUERYRBINFO>() as u32, ..zeroed() };
            if SHQueryRecycleBinW(PCWSTR::null(), &mut i).is_ok() { (i.i64Size.max(0) as u64, i.i64NumItems.max(0) as u64) } else { (0, 0) }
        })
    }
    pub fn empty_recycle_bin() -> io::Result<()> {
        on_shell_thread(|| unsafe { SHEmptyRecycleBinW(None, PCWSTR::null(), SHERB_NOCONFIRMATION | SHERB_NOPROGRESSUI | SHERB_NOSOUND).map_err(werr) })
    }

    /* ----------------------------------- clipboard -------------------------------- */

    struct Clip;
    impl Clip {
        fn open() -> io::Result<Clip> {
            for _ in 0..20 {
                if unsafe { OpenClipboard(None) }.is_ok() { return Ok(Clip); }
                std::thread::sleep(std::time::Duration::from_millis(15));
            }
            Err(io::Error::new(io::ErrorKind::WouldBlock, "Another program is using the clipboard"))
        }
        unsafe fn put(&self, format: u32, bytes: &[u8]) -> io::Result<()> {
            let g = GlobalAlloc(GMEM_MOVEABLE, bytes.len()).map_err(werr)?;
            std::ptr::copy_nonoverlapping(bytes.as_ptr(), GlobalLock(g) as *mut u8, bytes.len());
            let _ = GlobalUnlock(g);
            SetClipboardData(format, Some(HANDLE(g.0))).map_err(werr)?;
            Ok(())
        }
        unsafe fn get(&self, format: u32) -> Option<Vec<u8>> {
            let g = HGLOBAL(GetClipboardData(format).ok()?.0);
            let p = GlobalLock(g) as *const u8;
            if p.is_null() { return None; }
            let v = std::slice::from_raw_parts(p, GlobalSize(g)).to_vec();
            let _ = GlobalUnlock(g);
            Some(v)
        }
    }
    impl Drop for Clip { fn drop(&mut self) { unsafe { let _ = CloseClipboard(); } } }

    const CF_HDROP: u32 = 15;
    const CF_DIB: u32 = 8;
    const CMIC_MASK_UNICODE: u32 = 0x4000;
    fn format(name: &str) -> u32 { unsafe { RegisterClipboardFormatW(&HSTRING::from(name)) } }

    /// Puts files on the Windows clipboard, so they can be pasted in any program.
    pub fn clipboard_set_files(paths: &[PathBuf], cut: bool) -> io::Result<()> {
        // DROPFILES header: offset of the list, unused point and flag, then "wide characters".
        let mut b: Vec<u8> = Vec::new();
        for v in [20u32, 0, 0, 0, 1] { b.extend(v.to_le_bytes()); }
        for p in paths { for u in wide(p) { b.extend(u.to_le_bytes()); } }
        b.extend([0, 0]);
        let c = Clip::open()?;
        unsafe {
            EmptyClipboard().map_err(werr)?;
            c.put(CF_HDROP, &b)?;
            c.put(format("Preferred DropEffect"), &(if cut { 2u32 } else { 5 }).to_le_bytes())
        }
    }

    pub enum Clipboard { Empty, Files { paths: Vec<String>, cut: bool }, Image }

    pub fn clipboard_peek() -> Clipboard {
        unsafe {
            if IsClipboardFormatAvailable(CF_HDROP).is_ok() {
                let Ok(c) = Clip::open() else { return Clipboard::Empty };
                let Ok(h) = GetClipboardData(CF_HDROP) else { return Clipboard::Empty };
                let drop = HDROP(h.0);
                let mut paths = Vec::new();
                for i in 0..DragQueryFileW(drop, u32::MAX, None) {
                    let mut buf = vec![0u16; DragQueryFileW(drop, i, None) as usize + 1];
                    let n = DragQueryFileW(drop, i, Some(&mut buf)) as usize;
                    paths.push(String::from_utf16_lossy(&buf[..n]));
                }
                let effect = c.get(format("Preferred DropEffect")).and_then(|v| v.get(..4).map(|b| b[0])).unwrap_or(1);
                return Clipboard::Files { paths, cut: effect & 2 != 0 && effect & 1 == 0 };
            }
            if IsClipboardFormatAvailable(format("PNG")).is_ok() || IsClipboardFormatAvailable(CF_DIB).is_ok() { return Clipboard::Image; }
        }
        Clipboard::Empty
    }

    pub fn clipboard_clear() { if let Ok(_c) = Clip::open() { unsafe { let _ = EmptyClipboard(); } } }

    /// A copied screenshot or picture, as PNG.
    pub fn clipboard_png() -> Option<Vec<u8>> {
        let (png, dib) = { let c = Clip::open().ok()?; unsafe { (c.get(format("PNG")), c.get(CF_DIB)) } };
        if let Some(p) = png.filter(|p| p.starts_with(b"\x89PNG")) { return Some(p); }
        let d = image::codecs::bmp::BmpDecoder::new_without_file_header(io::Cursor::new(dib?)).ok()?;
        let mut out = Vec::new();
        image::DynamicImage::from_decoder(d).ok()?.to_rgb8().write_to(&mut io::Cursor::new(&mut out), image::ImageFormat::Png).ok()?;
        Some(out)
    }

    /* --------------------------- drag out and the Windows menu -------------------------- */

    struct Pidls(Vec<*mut ITEMIDLIST>);
    impl Pidls {
        fn new(paths: &[PathBuf]) -> Pidls {
            Pidls(paths.iter().filter_map(|p| unsafe {
                let mut id = std::ptr::null_mut();
                SHParseDisplayName(PCWSTR(wide(p).as_ptr()), None, &mut id, 0, None).ok()?;
                (!id.is_null()).then_some(id)
            }).collect())
        }
    }
    impl Drop for Pidls { fn drop(&mut self) { for p in &self.0 { unsafe { ILFree(Some(*p)) } } } }

    /// Starts a real Windows drag, so files can be dropped into any program. Call on the UI
    /// thread; returns when the mouse is released.
    pub fn drag_out(hwnd: isize, paths: &[PathBuf]) -> bool {
        let ids = Pidls::new(paths);
        if ids.0.is_empty() { return false; }
        unsafe {
            let list: Vec<*const ITEMIDLIST> = ids.0.iter().map(|p| *p as *const _).collect();
            let Ok(arr) = SHCreateShellItemArrayFromIDLists(&list) else { return false };
            let Ok(data) = arr.BindToHandler::<_, IDataObject>(None, &BHID_DataObject) else { return false };
            let allowed = DROPEFFECT(DROPEFFECT_COPY.0 | DROPEFFECT_MOVE.0 | DROPEFFECT_LINK.0);
            SHDoDragDrop(Some(HWND(hwnd as *mut c_void)), &data, None, allowed).is_ok_and(|e| e.0 != 0)
        }
    }

    thread_local! { static MENU: std::cell::RefCell<Option<IContextMenu>> = const { std::cell::RefCell::new(None) }; }

    /// Submenus such as "Send to" draw themselves through these messages.
    unsafe extern "system" fn menu_proc(h: HWND, msg: u32, w: WPARAM, l: LPARAM, _: usize, _: usize) -> LRESULT {
        if matches!(msg, WM_INITMENUPOPUP | WM_DRAWITEM | WM_MEASUREITEM | WM_MENUCHAR) {
            if let Some(m) = MENU.with(|m| m.borrow().clone()) {
                if let Ok(m3) = m.cast::<IContextMenu3>() {
                    let mut r = LRESULT(0);
                    if m3.HandleMenuMsg2(msg, w, l, Some(&mut r)).is_ok() { return if msg == WM_MENUCHAR { r } else { LRESULT((msg != WM_INITMENUPOPUP) as isize) }; }
                } else if let Ok(m2) = m.cast::<IContextMenu2>() {
                    if m2.HandleMenuMsg(msg, w, l).is_ok() { return LRESULT((msg != WM_INITMENUPOPUP) as isize); }
                }
            }
        }
        DefSubclassProc(h, msg, w, l)
    }

    /// Shows the full Windows context menu (7-Zip, Git, "Send to"…) at the mouse pointer.
    pub fn shell_menu(hwnd: isize, paths: &[PathBuf]) {
        let hwnd = HWND(hwnd as *mut c_void);
        let ids = Pidls::new(paths);
        if ids.0.is_empty() { return; }
        unsafe {
            // All items share the first one's folder; the shell wants names relative to it.
            let mut rel: Vec<*const ITEMIDLIST> = Vec::new();
            let mut folder: Option<IShellFolder> = None;
            for id in &ids.0 {
                let mut last = std::ptr::null_mut();
                let Ok(f) = SHBindToParent::<IShellFolder>(*id, Some(&mut last)) else { continue };
                rel.push(last);
                folder.get_or_insert(f);
            }
            let Some(folder) = folder else { return };
            let Ok(menu) = folder.GetUIObjectOf::<IContextMenu>(hwnd, &rel, None) else { return };
            let Ok(popup) = CreatePopupMenu() else { return };
            if menu.QueryContextMenu(popup, 0, 1, 0x7FFF, CMF_NORMAL | CMF_EXPLORE).is_ok() {
                let mut at = POINT::default();
                let _ = GetCursorPos(&mut at);
                MENU.with(|m| *m.borrow_mut() = Some(menu.clone()));
                let _ = SetWindowSubclass(hwnd, Some(menu_proc), 0x5253, 0);
                let _ = SetForegroundWindow(hwnd);
                let cmd = TrackPopupMenuEx(popup, (TPM_RETURNCMD | TPM_RIGHTBUTTON).0, at.x, at.y, hwnd, None).0;
                let _ = RemoveWindowSubclass(hwnd, Some(menu_proc), 0x5253);
                MENU.with(|m| *m.borrow_mut() = None);
                if cmd > 0 {
                    let verb = (cmd as usize - 1) as *const u8;
                    let i = CMINVOKECOMMANDINFOEX {
                        cbSize: size_of::<CMINVOKECOMMANDINFOEX>() as u32, fMask: CMIC_MASK_UNICODE | CMIC_MASK_PTINVOKE, hwnd,
                        lpVerb: windows::core::PCSTR(verb), lpVerbW: PCWSTR(verb as *const u16), nShow: SW_SHOWNORMAL.0, ptInvoke: at, ..Default::default()
                    };
                    let _ = menu.InvokeCommand(&i as *const _ as *const CMINVOKECOMMANDINFO);
                }
            }
            let _ = DestroyMenu(popup);
        }
    }
}

#[cfg(not(windows))]
pub use other::*;

#[cfg(not(windows))]
mod other {
    use super::{Activity, Drive};
    use std::{fs::Metadata, io, path::{Path, PathBuf}};

    pub fn activity() -> Activity { Activity::default() }
    pub fn replace_file(old: &Path, new: &Path) -> io::Result<()> { std::fs::rename(new, old) }
    pub fn lowest_priority() {}
    pub fn background(_: bool) {}
    pub fn drive_letters() -> u32 { 0 }
    pub fn fixed_drives() -> Vec<Drive> { vec![Drive { mount: "/".into(), total: 1, free: 0, external: true, spinning: false }] }
    pub fn attr_flags(_: &Metadata) -> u8 { 0 }
    pub fn is_dir_attr(_: &Metadata) -> bool { false }
    pub fn file_id(p: &Path) -> Option<(u32, u64)> { use std::os::unix::fs::MetadataExt; std::fs::metadata(p).ok().map(|m| (m.dev() as u32, m.ino())) }
    pub fn watch_changes(_: &str, _: impl FnMut(Option<&str>) -> bool) -> io::Result<()> { Err(io::ErrorKind::Unsupported.into()) }
    pub fn shell_open(p: &Path, _: Option<&str>) -> io::Result<()> {
        std::process::Command::new(if cfg!(target_os = "macos") { "open" } else { "xdg-open" }).arg(p).spawn().map(|_| ())
    }
    pub fn open_with(_: &Path) {}
    pub fn shell_thumb(_: &Path, _: u32, _: bool) -> Option<image::RgbaImage> { None }
    pub fn media_tags(_: &Path) -> [Option<String>; 3] { Default::default() }
    pub fn recycle_bin() -> (u64, u64) { (0, 0) }
    pub fn empty_recycle_bin() -> io::Result<()> { Err(io::ErrorKind::Unsupported.into()) }
    pub enum Clipboard { Empty, #[allow(dead_code)] Files { paths: Vec<String>, cut: bool }, #[allow(dead_code)] Image }
    pub fn clipboard_set_files(_: &[PathBuf], _: bool) -> io::Result<()> { Err(io::ErrorKind::Unsupported.into()) }
    pub fn clipboard_peek() -> Clipboard { Clipboard::Empty }
    pub fn clipboard_clear() {}
    pub fn clipboard_png() -> Option<Vec<u8>> { None }
}
