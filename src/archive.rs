//! Looking into archives and taking things out of them.
//!
//! ZIP files are read with the `zip` crate, which can jump straight to a file. Everything else
//! (7z, RAR, TAR and its compressed forms, CAB, ISO, LZH…) goes through libarchive, which is part
//! of Windows as `archiveint.dll` and is kept up to date by it.

use crate::common::*;
use std::{fs, io::{self, Read, Write}, path::{Path, PathBuf}, time::{Duration, Instant}};

/// Files opened from inside an archive are unpacked below a folder of this name.
pub const OPENED: &str = "rsx-opened";
const MAX_ITEMS: usize = 50_000;
/// Opening one file should not fill the disk.
const MAX_OPEN: u64 = 4 << 30;

pub struct Item { pub index: usize, pub name: String, pub size: Option<u64>, pub mtime: u64, pub dir: bool, pub locked: bool, link: bool }

pub struct Listing { pub items: Vec<Item>, pub complete: bool }

const LOCKED: &str = "This archive is protected with a password, which RSExplorer cannot open yet";

/// Calls `f` for each entry, in order. It returns false to stop.
type Visit<'a> = dyn FnMut(&Item, &mut dyn Read) -> Result<bool, String> + 'a;

fn walk(path: &Path, data: bool, f: &mut Visit) -> Result<(), String> {
    if ["zip", "jar"].contains(&ext_of(&path.to_string_lossy()).as_str()) {
        let file = fs::File::open(path).map_err(|e| e.to_string())?;
        if let Ok(z) = zip::ZipArchive::new(io::BufReader::new(file)) {
            if let Some(r) = walk_zip(z, data, f) { return r; }
        }
    }
    #[cfg(windows)]
    return lib::walk(path, f);
    #[cfg(not(windows))]
    Err("This kind of archive cannot be read here".into())
}

/// `None` when the archive uses a compression the crate does not know.
fn walk_zip<R: Read + io::Seek>(mut z: zip::ZipArchive<R>, data: bool, f: &mut Visit) -> Option<Result<(), String>> {
    use zip::CompressionMethod as M;
    if data {
        for i in 0..z.len() {
            if let Ok(e) = z.by_index_raw(i) { if !matches!(e.compression(), M::Stored | M::Deflated | M::Deflate64) && !e.encrypted() { return None; } }
        }
    }
    for i in 0..z.len() {
        let item = match z.by_index_raw(i) {
            Ok(e) => Item {
                index: i, name: e.name().replace('\\', "/"), size: Some(e.size()), dir: e.is_dir(), locked: e.encrypted(), link: e.is_symlink(),
                mtime: e.last_modified().map_or(0, zip_secs),
            },
            Err(e) => return Some(Err(e.to_string())),
        };
        let go = if data && !item.dir && !item.locked {
            match z.by_index(i) { Ok(mut e) => f(&item, &mut e), Err(e) => Err(e.to_string()) }
        } else { f(&item, &mut io::empty()) };
        match go { Ok(true) => {} Ok(false) => break, Err(e) => return Some(Err(e)) }
    }
    Some(Ok(()))
}

/// ZIP's calendar date → Unix seconds.
fn zip_secs(t: zip::DateTime) -> u64 {
    let (y, m, d) = (t.year() as i64 - (t.month() <= 2) as i64, t.month() as i64, t.day() as i64);
    let days = y * 365 + y / 4 - y / 100 + y / 400 + (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1 - 719_468;
    (days * 86_400 + t.hour() as i64 * 3600 + t.minute() as i64 * 60 + t.second() as i64).max(0) as u64
}

/* --------------------------------------- names ---------------------------------- */

/// Where an entry may be written, relative to the target. An archive can name files anything, so
/// nothing may climb out of the folder, name a drive or device, or hide in a second data stream.
pub fn safe_name(name: &str) -> Option<PathBuf> {
    let mut out = PathBuf::new();
    for part in name.split(['/', '\\']) {
        if part.is_empty() || part == "." { continue; }
        if part == ".." { return None; }
        let mut s: String = part.chars().map(|c| if (c as u32) < 32 || matches!(c, '<' | '>' | ':' | '"' | '|' | '?' | '*') { '_' } else { c }).collect();
        while s.ends_with(['.', ' ']) { s.pop(); s.push('_'); }
        let stem = s.split('.').next().unwrap_or("").trim_end().to_ascii_uppercase();
        let device = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL") || (stem.len() == 4 && (stem.starts_with("COM") || stem.starts_with("LPT")) && stem.ends_with(|c: char| c.is_ascii_digit()));
        out.push(if device { format!("_{s}") } else { s });
    }
    (!out.as_os_str().is_empty()).then_some(out)
}

/// Windows remembers that a file came from the internet and warns before running it. What comes
/// out of a downloaded archive came from there too.
fn pass_on_origin(archive: &Path, file: &Path) {
    if !cfg!(windows) { return; }
    let stream = |p: &Path| { let mut s = p.as_os_str().to_os_string(); s.push(":Zone.Identifier"); PathBuf::from(s) };
    if let Ok(mark) = fs::read(stream(archive)) { let _ = fs::write(stream(file), mark); }
}

/* -------------------------------------- listing --------------------------------- */

/// Everything inside, or as much as could be read within `limit`: a TAR has no table of contents.
pub fn list(path: &Path, limit: Duration) -> Result<Listing, String> {
    let (start, mut items, mut complete) = (Instant::now(), Vec::new(), true);
    walk(path, false, &mut |it, _| {
        if items.len() >= MAX_ITEMS || start.elapsed() > limit { complete = false; return Ok(false); }
        items.push(Item { index: it.index, name: it.name.clone(), size: it.size, mtime: it.mtime, dir: it.dir, locked: it.locked, link: it.link });
        Ok(true)
    })?;
    Ok(Listing { items, complete })
}

/* ------------------------------------- unpacking -------------------------------- */

fn copy(from: &mut dyn Read, to: &Path, job: Option<&Job>, max: u64) -> Result<(), String> {
    let mut out = fs::File::create(to).map_err(|e| format!("{}: {e}", file_name_of(&to.to_string_lossy())))?;
    let (mut buf, mut total) = (vec![0u8; 256 << 10], 0u64);
    loop {
        if job.is_some_and(|j| j.cancelled()) { drop(out); let _ = fs::remove_file(to); return Err("Cancelled".into()); }
        let r = match from.read(&mut buf) {
            Ok(0) => return Ok(()),
            Ok(n) => { total += n as u64; if total > max { Err("The file is too large to open from here. Extract it instead.".to_string()) } else { out.write_all(&buf[..n]).map(|_| n).map_err(|e| e.to_string()) } }
            Err(e) => Err(e.to_string()),
        };
        match r { Ok(n) => if let Some(j) = job { j.add_bytes(n as u64) }, Err(e) => { drop(out); let _ = fs::remove_file(to); return Err(e); } }
    }
}

/// Unpacks one file to look at it, into a folder of its own below `base`.
pub fn open_one(path: &Path, index: usize, base: &Path) -> Result<PathBuf, String> {
    let mut found = None;
    walk(path, true, &mut |it, data| {
        if it.index != index { return Ok(true); }
        if it.locked { return Err(LOCKED.into()); }
        if it.dir || it.link { return Err("This is not a file".into()); }
        let name = safe_name(&it.name).and_then(|p| p.file_name().map(|n| n.to_os_string())).ok_or("This file has no usable name")?;
        fs::create_dir_all(base).map_err(|e| e.to_string())?;
        let out = base.join(name);
        copy(data, &out, None, MAX_OPEN)?;
        pass_on_origin(path, &out);
        found = Some(out);
        Ok(false)
    })?;
    found.ok_or_else(|| "The file is no longer in the archive".into())
}

/// Unpacks everything into the new folder `dest`, or only `inner` (a file or folder in the
/// archive), which then becomes `dest` itself. Returns how many entries were left out.
pub fn extract(path: &Path, dest: &Path, inner: Option<&str>, job: &Job) -> Result<usize, String> {
    let (mut skipped, mut count) = (0, 0);
    if let Ok(l) = list(path, Duration::from_secs(5)) {
        use std::sync::atomic::Ordering::Relaxed;
        if l.complete {
            let mine = l.items.iter().filter(|i| within(&i.name, inner).is_some());
            let (n, bytes) = mine.fold((0, 0), |a, i| (a.0 + 1, a.1 + i.size.unwrap_or(0)));
            job.total.store(n, Relaxed);
            job.bytes_total.store(bytes, Relaxed);
        }
    }
    walk(path, true, &mut |it, data| {
        if job.cancelled() { return Ok(false); }
        let Some(rel) = within(&it.name, inner) else { return Ok(true) };
        if it.locked { return Err(LOCKED.into()); }
        job.set_current(&it.name);
        job.tick();
        let out = if rel.is_empty() { dest.to_path_buf() } else {
            match safe_name(rel) { Some(r) => dest.join(r), None => { skipped += 1; return Ok(true); } }
        };
        // Links could point anywhere on the disk.
        if it.link { skipped += 1; return Ok(true); }
        if it.dir { fs::create_dir_all(&out).map_err(|e| e.to_string())?; count += 1; return Ok(true); }
        if let Some(p) = out.parent() { fs::create_dir_all(p).map_err(|e| e.to_string())?; }
        copy(data, &out, Some(job), u64::MAX)?;
        if it.mtime > 0 {
            let t = std::time::UNIX_EPOCH + Duration::from_secs(it.mtime);
            let _ = fs::File::options().write(true).open(&out).and_then(|f| f.set_modified(t));
        }
        pass_on_origin(path, &out);
        count += 1;
        Ok(true)
    })?;
    if count == 0 && !job.cancelled() { return Err("Nothing could be extracted".into()); }
    Ok(skipped)
}

/// The part of `name` below `inner`: empty for `inner` itself, `None` for anything else.
fn within<'a>(name: &'a str, inner: Option<&str>) -> Option<&'a str> {
    let n = name.trim_start_matches("./").trim_end_matches('/');
    match inner {
        None => Some(n),
        Some(i) => n.strip_prefix(i.trim_matches('/')).filter(|r| r.is_empty() || r.starts_with('/')).map(|r| r.trim_start_matches('/')),
    }
}

/* ------------------------------------- libarchive ------------------------------- */

#[cfg(windows)]
mod lib {
    use super::{Item, Visit, LOCKED};
    use crate::common::ext_of;
    use std::{ffi::{c_char, c_int, c_void, CStr}, io::{self, Read}, os::windows::ffi::OsStrExt, path::Path, sync::OnceLock};
    use windows::{core::{s, w, PCSTR}, Win32::System::LibraryLoader::{GetProcAddress, LoadLibraryExW, LOAD_LIBRARY_SEARCH_SYSTEM32}};

    type A = *mut c_void;
    type E = *mut c_void;
    type Setup = unsafe extern "C" fn(A) -> c_int;

    struct Api {
        new: unsafe extern "C" fn() -> A,
        free: Setup,
        open: unsafe extern "C" fn(A, *const u16, usize) -> c_int,
        next: unsafe extern "C" fn(A, *mut E) -> c_int,
        read: unsafe extern "C" fn(A, *mut c_void, usize) -> isize,
        error: unsafe extern "C" fn(A) -> *const c_char,
        option: unsafe extern "C" fn(A, *const c_char, *const c_char, *const c_char) -> c_int,
        name_w: unsafe extern "C" fn(E) -> *const u16,
        name_8: unsafe extern "C" fn(E) -> *const c_char,
        link_w: unsafe extern "C" fn(E) -> *const u16,
        kind: unsafe extern "C" fn(E) -> u16,
        size: unsafe extern "C" fn(E) -> i64,
        has_size: unsafe extern "C" fn(E) -> c_int,
        mtime: unsafe extern "C" fn(E) -> i64,
        locked: unsafe extern "C" fn(E) -> c_int,
        setup: Vec<Setup>,
        raw: Setup,
    }

    /// Named one by one: "all" would include filters that start other programs, and mtree, which
    /// refers to files elsewhere on the disk.
    const SETUP: [PCSTR; 16] = [
        s!("archive_read_support_filter_gzip"), s!("archive_read_support_filter_bzip2"), s!("archive_read_support_filter_xz"), s!("archive_read_support_filter_lzma"),
        s!("archive_read_support_filter_zstd"), s!("archive_read_support_filter_compress"), s!("archive_read_support_filter_rpm"),
        s!("archive_read_support_format_7zip"), s!("archive_read_support_format_rar"), s!("archive_read_support_format_rar5"), s!("archive_read_support_format_tar"),
        s!("archive_read_support_format_cab"), s!("archive_read_support_format_iso9660"), s!("archive_read_support_format_lha"), s!("archive_read_support_format_zip"),
        s!("archive_read_support_format_cpio"),
    ];

    fn api() -> Option<&'static Api> {
        static API: OnceLock<Option<Api>> = OnceLock::new();
        API.get_or_init(|| {
            // SAFETY: the library comes from System32 only, and each signature is libarchive's
            // documented one (archive.h, archive_entry.h).
            unsafe {
                let dll = LoadLibraryExW(w!("archiveint.dll"), None, LOAD_LIBRARY_SEARCH_SYSTEM32).ok()?;
                macro_rules! get { ($n:expr) => { std::mem::transmute(GetProcAddress(dll, $n)?) } }
                Some(Api {
                    new: get!(s!("archive_read_new")), free: get!(s!("archive_read_free")), open: get!(s!("archive_read_open_filename_w")), next: get!(s!("archive_read_next_header")),
                    read: get!(s!("archive_read_data")), error: get!(s!("archive_error_string")), option: get!(s!("archive_read_set_format_option")),
                    name_w: get!(s!("archive_entry_pathname_w")), name_8: get!(s!("archive_entry_pathname")), link_w: get!(s!("archive_entry_hardlink_w")),
                    kind: get!(s!("archive_entry_filetype")), size: get!(s!("archive_entry_size")), has_size: get!(s!("archive_entry_size_is_set")),
                    mtime: get!(s!("archive_entry_mtime")), locked: get!(s!("archive_entry_is_encrypted")), raw: get!(s!("archive_read_support_format_raw")),
                    // An older Windows may lack a format; the others still work.
                    setup: SETUP.iter().filter_map(|n| GetProcAddress(dll, *n).map(|f| std::mem::transmute::<_, Setup>(f))).collect(),
                })
            }
        }).as_ref()
    }

    struct Reader { api: &'static Api, a: A }
    impl Drop for Reader { fn drop(&mut self) { unsafe { (self.api.free)(self.a); } } }
    impl Reader {
        fn error(&self) -> String {
            // SAFETY: the string belongs to the archive, which is still open; it is copied.
            let s = unsafe { let p = (self.api.error)(self.a); if p.is_null() { String::new() } else { CStr::from_ptr(p).to_string_lossy().to_string() } };
            let low = s.to_lowercase();
            if low.contains("encrypt") || low.contains("passphrase") { LOCKED.into() }
            else if s.is_empty() || low.contains("unrecognized") { "This archive is damaged or of a kind that cannot be read".into() }
            else { format!("The archive could not be read: {s}") }
        }
    }
    impl Read for Reader {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            // SAFETY: writes at most `buf.len()` bytes into `buf`.
            let n = unsafe { (self.api.read)(self.a, buf.as_mut_ptr().cast(), buf.len()) };
            if n < 0 { Err(io::Error::other(self.error())) } else { Ok(n as usize) }
        }
    }

    unsafe fn wide(p: *const u16) -> Option<String> {
        if p.is_null() { return None; }
        let mut n = 0;
        while *p.add(n) != 0 { n += 1; }
        Some(String::from_utf16_lossy(std::slice::from_raw_parts(p, n)))
    }

    pub fn walk(path: &Path, f: &mut Visit) -> Result<(), String> {
        let api = api().ok_or("This version of Windows can only show ZIP archives here")?;
        let file: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
        // SAFETY: `r` owns the archive and frees it once. An entry is only used until the next
        // call to `next`, and its strings are copied at once.
        unsafe {
            let a = (api.new)();
            if a.is_null() { return Err("Not enough memory".into()); }
            let mut r = Reader { api, a };
            for s in &api.setup { s(a); }
            // A single packed file, such as `notes.txt.gz`, has no names inside.
            let single = matches!(ext_of(&path.to_string_lossy()).as_str(), "gz" | "bz2" | "xz" | "zst" | "lzma" | "z");
            if single { (api.raw)(a); }
            (api.option)(a, c"tar".as_ptr(), c"hdrcharset".as_ptr(), c"UTF-8".as_ptr());
            if (api.open)(a, file.as_ptr(), 128 << 10) < -20 { return Err(r.error()); }
            for index in 0.. {
                let mut e: E = std::ptr::null_mut();
                match (api.next)(a, &mut e) {
                    1 => return Ok(()),
                    x if x < -20 => return Err(r.error()),
                    _ => {}
                }
                let p = (api.name_8)(e);
                let bytes = if p.is_null() { None } else { CStr::from_ptr(p).to_str().ok().map(str::to_string) };
                let mut name = wide((api.name_w)(e)).or(bytes).unwrap_or_else(|| format!("unnamed {}", index + 1)).replace('\\', "/");
                if single && index == 0 && name == "data" { name = path.file_stem().map_or(name, |s| s.to_string_lossy().to_string()); }
                let kind = (api.kind)(e) & 0xF000;
                let item = Item {
                    index, name, size: ((api.has_size)(e) != 0).then(|| (api.size)(e).max(0) as u64), mtime: (api.mtime)(e).max(0) as u64,
                    dir: kind == 0x4000, locked: (api.locked)(e) != 0, link: (kind != 0x4000 && kind != 0x8000 && kind != 0) || !(api.link_w)(e).is_null(),
                };
                if !f(&item, &mut r)? { return Ok(()); }
            }
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_stay_inside_the_folder() {
        let s = |n: &str| safe_name(n).map(|p| p.to_string_lossy().replace('\\', "/"));
        assert_eq!(s("a/b.txt").as_deref(), Some("a/b.txt"));
        assert_eq!(s("/etc/x").as_deref(), Some("etc/x"));
        assert_eq!(s("C:\\Windows\\x").as_deref(), Some("C_/Windows/x"));
        assert_eq!(s("x.txt:evil").as_deref(), Some("x.txt_evil"));
        assert_eq!(s("a/con.txt").as_deref(), Some("a/_con.txt"));
        assert_eq!(s("a. /b").as_deref(), Some("a._/b"));
        for bad in ["../x", "a/../../x", "a\\..\\x", "", "/", "."] { assert_eq!(s(bad), None, "{bad}"); }
    }

    #[test]
    fn picks_one_item() {
        assert_eq!(within("./a/b/c", Some("a/b")), Some("c"));
        assert_eq!(within("a/b", Some("a/b")), Some(""));
        assert_eq!(within("a/bc", Some("a/b")), None);
        assert_eq!(within("a/", None), Some("a"));
    }

    fn scratch(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("rsx-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    /// libarchive opens files so that programs started meanwhile inherit them. Other tests start
    /// some, which keep our files in use until they end.
    #[cfg(windows)]
    fn remove_when_free(dir: &Path) {
        let start = Instant::now();
        while let Err(e) = fs::remove_dir_all(dir) {
            assert!(start.elapsed() < Duration::from_secs(20), "{}: {e}", dir.display());
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    #[test]
    fn zip_with_a_hostile_name() {
        let d = scratch("zip");
        let mut z = zip::ZipWriter::new(fs::File::create(d.join("a.zip")).unwrap());
        for n in ["Été/日本.txt", "../out.txt", "b.txt"] { z.start_file(n, zip::write::SimpleFileOptions::default()).unwrap(); z.write_all(n.as_bytes()).unwrap(); }
        z.finish().unwrap();
        let (jobs, zip) = (Jobs::new(), d.join("a.zip"));
        assert_eq!(list(&zip, Duration::from_secs(5)).unwrap().items.len(), 3);
        assert_eq!(extract(&zip, &d.join("all"), None, &jobs.create("extract", "")).unwrap(), 1);
        assert_eq!(fs::read_to_string(d.join("all/Été/日本.txt")).unwrap(), "Été/日本.txt");
        assert!(!d.join("out.txt").exists());
        extract(&zip, &d.join("one.txt"), Some("Été/日本.txt"), &jobs.create("extract", "")).unwrap();
        assert!(d.join("one.txt").is_file());
        assert_eq!(fs::read_to_string(open_one(&zip, 2, &d.join("o")).unwrap()).unwrap(), "b.txt");
        fs::remove_dir_all(&d).unwrap();
    }

    /// A TAR made by hand: Unicode names and a link that leads out of the folder.
    #[cfg(windows)]
    #[test]
    fn tar_through_the_library_of_windows() {
        fn head(name: &str, size: usize, kind: u8, link: &str) -> Vec<u8> {
            let mut h = vec![0u8; 512];
            h[..name.len()].copy_from_slice(name.as_bytes());
            h[100..107].copy_from_slice(b"0000644");
            h[124..135].copy_from_slice(format!("{size:011o}").as_bytes());
            h[136..147].copy_from_slice(b"14000000000");
            h[156] = kind;
            h[157..157 + link.len()].copy_from_slice(link.as_bytes());
            h[257..265].copy_from_slice(b"ustar\x0000");
            h[148..156].copy_from_slice(b"        ");
            let sum: u32 = h.iter().map(|b| *b as u32).sum();
            h[148..155].copy_from_slice(format!("{sum:06o}\0").as_bytes());
            h
        }
        let d = scratch("tar");
        let mut t = head("Été/日本 [1].txt", 5, b'0', "");
        t.extend(b"hello"); t.resize(1024, 0);
        t.extend(head("evil", 0, b'2', "../../x"));
        t.resize(t.len() + 1024, 0);
        fs::write(d.join("a.tar"), &t).unwrap();
        let l = list(&d.join("a.tar"), Duration::from_secs(5)).unwrap();
        assert_eq!((l.items[0].name.as_str(), l.items[0].size), ("Été/日本 [1].txt", Some(5)));
        let n = extract(&d.join("a.tar"), &d.join("out"), None, &Jobs::new().create("extract", "")).unwrap();
        assert_eq!(n, 1);
        assert_eq!(fs::read_to_string(d.join("out/Été/日本 [1].txt")).unwrap(), "hello");
        assert!(list(&{ fs::write(d.join("bad.7z"), b"not an archive").unwrap(); d.join("bad.7z") }, Duration::from_secs(5)).is_err());
        remove_when_free(&d);
    }
}
