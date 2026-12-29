//! Cleanup suggestions.
//!
//! Two levels, and the difference matters:
//! * **safe**: caches and temporary files that programs rebuild by themselves. Removed for
//!   good, but only from folders this module works out itself, never from paths a client sends.
//! * **review**: the user's own files. Only ever suggested; the UI moves the ones the user
//!   picks to the Recycle Bin, where they can be restored.

use crate::common::*;
use crate::fsindex::*;
use crate::sys;
use axum::{extract::{Query, State}, response::Json};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::atomic::Ordering,
    time::{Duration, Instant},
};

const DAY: u64 = 86_400;
const MB: u64 = 1 << 20;
const MAX_ITEMS: usize = 400;

/// Where things live for this user. A struct, so tests can point it at a sandbox.
pub struct Env { home: PathBuf, local: PathBuf, roaming: PathBuf, temp: PathBuf, downloads: PathBuf, desktop: PathBuf, documents: PathBuf }

impl Env {
    fn real() -> Option<Env> {
        let home = home_dir()?;
        let at = |n: &str| known_folder(n).unwrap_or_else(|| home.join(n));
        Some(Env {
            downloads: at("Downloads"), desktop: at("Desktop"), documents: at("Documents"),
            home, local: std::env::var_os("LOCALAPPDATA")?.into(), roaming: std::env::var_os("APPDATA")?.into(),
            temp: std::env::temp_dir(),
        })
    }
}

#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct Found { path: String, name: String, size: u64, mtime: u64, is_dir: bool, note: String }

#[derive(Serialize, Default)]
pub struct Category { id: &'static str, title: &'static str, desc: &'static str, level: &'static str, size: u64, count: usize, items: Vec<Found> }

impl Category {
    fn new(id: &'static str, level: &'static str, title: &'static str, desc: &'static str, mut items: Vec<Found>) -> Category {
        items.sort_by_key(|i| std::cmp::Reverse(i.size));
        items.truncate(MAX_ITEMS);
        Category { id, title, desc, level, size: items.iter().map(|i| i.size).sum(), count: items.len(), items }
    }
}

/* --------------------------------------- safe ------------------------------------ */

/// (bytes, newest change) of a file or folder; links are not followed.
fn weigh(p: &Path, until: Instant) -> (u64, u64) {
    let Ok(md) = fs::symlink_metadata(p) else { return (0, u64::MAX) };
    // Unpacked files keep old dates, so creation time counts too.
    let seen = |m: &fs::Metadata| mtime_secs(m).max(secs(m.created()));
    if md.file_type().is_symlink() { return (0, u64::MAX); }
    if !md.is_dir() { return (md.len(), seen(&md)); }
    let (mut size, mut newest) = (0, seen(&md));
    let Ok(rd) = fs::read_dir(p) else { return (0, u64::MAX) };
    for e in rd.flatten() {
        if Instant::now() > until { return (size, u64::MAX); }
        let (s, n) = weigh(&e.path(), until);
        size += s;
        newest = newest.max(if n == u64::MAX { 0 } else { n });
    }
    (size, newest)
}

/// Chromium and Electron keep a cache open while they run; leave those alone.
fn in_use(dir: &Path) -> bool {
    ["index", "data_0", "Cache_Data/index", "Cache_Data/data_0", "js/index", "js/index-dir/the-real-index"].iter().any(|f| {
        let p = dir.join(f);
        p.is_file() && !exclusive(&p)
    })
}
#[cfg(windows)]
fn exclusive(p: &Path) -> bool {
    use std::os::windows::fs::OpenOptionsExt;
    fs::OpenOptions::new().read(true).write(true).share_mode(0).open(p).is_ok()
}
#[cfg(not(windows))]
fn exclusive(_: &Path) -> bool { true }

const BROWSER_PARTS: [&str; 7] = ["Cache", "Code Cache", "GPUCache", "ShaderCache", "DawnCache", "DawnGraphiteCache", "DawnWebGPUCache"];

/// Cache folders of browsers and Electron apps, recognised by their layout, not by name alone.
fn app_caches(env: &Env) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let mut look = |dir: &Path| {
        if dir.join("Code Cache").is_dir() || dir.join("GPUCache").is_dir() {
            out.extend(BROWSER_PARTS.iter().map(|p| dir.join(p)).filter(|p| p.is_dir()));
        }
    };
    let subdirs = |p: &Path| fs::read_dir(p).into_iter().flatten().flatten().filter(|e| e.file_type().is_ok_and(|t| t.is_dir())).map(|e| e.path()).collect::<Vec<_>>();
    for app in subdirs(&env.roaming) {
        look(&app);
        for sub in subdirs(&app) { look(&sub); }
    }
    for browser in ["Google/Chrome", "Microsoft/Edge", "BraveSoftware/Brave-Browser", "Vivaldi", "Chromium", "Opera Software/Opera Stable"] {
        let data = env.local.join(browser).join("User Data");
        look(&data);
        for profile in subdirs(&data) { look(&profile); }
    }
    for profile in subdirs(&env.local.join("Mozilla/Firefox/Profiles")) {
        let c = profile.join("cache2");
        if c.is_dir() { out.push(c); }
    }
    out
}

fn known(base: &Path, list: &[&str]) -> Vec<PathBuf> { list.iter().map(|p| base.join(p)).filter(|p| p.is_dir()).collect() }

/// Folders whose *contents* a safe category may remove.
fn safe_targets(id: &str, env: &Env) -> Vec<PathBuf> {
    match id {
        "temp" => {
            // Each entry on its own: something still being used must not go.
            // Nothing newer than the last boot either: a running program may still need it.
            let cutoff = now_secs().saturating_sub(2 * DAY).min(sysinfo::System::boot_time());
            let until = Instant::now() + Duration::from_secs(8);
            fs::read_dir(&env.temp).into_iter().flatten().flatten().map(|e| e.path()).filter(|p| weigh(p, until).1 < cutoff).collect()
        }
        "caches" => app_caches(env).into_iter().filter(|p| !in_use(p)).collect(),
        "shaders" => known(&env.local, &["NVIDIA/DXCache", "NVIDIA/GLCache", "D3DSCache", "AMD/DxCache", "AMD/DxcCache", "AMD/GLCache", "Intel/ShaderCache"]),
        "packages" => known(&env.local, &["npm-cache/_cacache", "pip/cache", "Yarn/Cache", "go-build", "NuGet/v3-cache", "NuGet/plugins-cache"]),
        "dumps" => known(&env.local, &["CrashDumps"]),
        _ => vec![],
    }
}

const SAFE: [(&str, &str, &str); 5] = [
    ("temp", "Temporary files", "Left behind by programs and installers, untouched for two days or more."),
    ("caches", "Browser and app caches", "Pages load once more from the web, then the cache fills again. You stay signed in. Apps that are open are skipped."),
    ("shaders", "Graphics shader caches", "Your graphics driver rebuilds these. Games may take a little longer to start the first time."),
    ("packages", "Developer download caches", "npm, pip, Yarn, Go and NuGet download packages again when a project needs them."),
    ("dumps", "Crash dumps", "Memory snapshots of programs that crashed. Only useful for reporting a bug."),
];

fn safe_categories(env: &Env, quiet: bool) -> Vec<Category> {
    std::thread::scope(|s| {
        let jobs: Vec<_> = SAFE.iter().map(|(id, title, desc)| s.spawn(move || {
            if quiet { sys::lowest_priority(); }
            let until = Instant::now() + Duration::from_secs(8);
            let items = safe_targets(id, env).into_iter().map(|p| {
                let (size, _) = weigh(&p, until);
                let path = display_path(&p);
                Found { name: file_name_of(&path), size, is_dir: p.is_dir(), mtime: 0, note: owner_of(&path, env), path }
            }).filter(|f| f.size > 0).collect();
            Category::new(id, "safe", title, desc, items)
        })).collect();
        jobs.into_iter().filter_map(|j| j.join().ok()).filter(|c| c.size > MB / 2).collect()
    })
}

/// The app a cache belongs to, for display.
fn owner_of(path: &str, env: &Env) -> String {
    [&env.roaming, &env.local].iter().filter_map(|b| Path::new(path).strip_prefix(b).ok()).map(|r| {
        r.components().map(|c| c.as_os_str().to_string_lossy().to_string()).take_while(|c| c != "User Data" && !BROWSER_PARTS.contains(&c.as_str())).take(2).collect::<Vec<_>>().join(" ")
    }).next().unwrap_or_default()
}

/// Deletes a file or folder for good. Links are removed as links, never entered; what is
/// locked stays. Returns the bytes freed.
fn purge(p: &Path, keep_top: bool, job: &Job) -> u64 {
    if job.cancelled() { return 0; }
    let Ok(md) = fs::symlink_metadata(p) else { return 0 };
    if md.file_type().is_symlink() { return 0; }
    if !md.is_dir() {
        let mut perm = md.permissions();
        #[allow(clippy::permissions_set_readonly_false)]
        if perm.readonly() { perm.set_readonly(false); let _ = fs::set_permissions(p, perm); }
        return if fs::remove_file(p).is_ok() { job.add_bytes(md.len()); md.len() } else { 0 };
    }
    let mut freed = 0;
    for e in fs::read_dir(p).into_iter().flatten().flatten() { freed += purge(&e.path(), false, job); }
    if !keep_top { let _ = fs::remove_dir(p); }
    freed
}

/* -------------------------------------- review ----------------------------------- */

struct Look<'a> { ix: &'a Index, now: u64, home: Option<u32>, downloads: Option<u32>, personal: Vec<u32> }

impl<'a> Look<'a> {
    fn new(ix: &'a Index, env: &Env, now: u64) -> Self {
        let id = |p: &Path| ix.find(&display_path(p));
        let personal = [&env.desktop, &env.downloads, &env.documents].into_iter().filter_map(|d| id(d)).collect();
        Look { ix, now, home: id(&env.home), downloads: id(&env.downloads), personal }
    }
    fn days(&self, n: &Node) -> u64 { self.now.saturating_sub(n.mtime as u64) / DAY }
    fn found(&self, id: u32, note: String) -> Found {
        let n = &self.ix.nodes[id as usize];
        Found { path: self.ix.path(id), name: self.ix.name(id).to_string(), size: n.disk(), mtime: n.mtime as u64, is_dir: n.is_dir(), note }
    }
    /// Part of an installed program or game: some folder above holds an executable.
    fn in_program(&self, id: u32) -> bool {
        let mut cur = self.ix.nodes[id as usize].parent;
        while cur != NONE && Some(cur) != self.home && self.ix.nodes[cur as usize].parent != NONE && !self.personal.contains(&cur) {
            if self.ix.children(cur).any(|c| matches!(self.ix.ext(c), "exe" | "dll")) { return true; }
            cur = self.ix.nodes[cur as usize].parent;
        }
        false
    }
    fn in_project(&self, id: u32) -> bool {
        let mut cur = self.ix.nodes[id as usize].parent;
        while cur != NONE {
            if self.ix.child(cur, ".git").is_some() || self.ix.children(cur).any(|c| self.ix.ext(c) == "uproject") { return true; }
            cur = self.ix.nodes[cur as usize].parent;
        }
        false
    }

    fn categories(&self) -> Vec<Category> {
        let ix = self.ix;
        let (mut installers, mut partial, mut stale, mut unpacked, mut big, mut builds, mut empty) = (vec![], vec![], vec![], vec![], vec![], vec![], vec![]);

        if let Some(d) = self.downloads {
            ix.walk(d, |id, n| if !n.is_dir() && n.flags & (LINK | CLOUD) == 0 {
                match ix.ext(id) {
                    "crdownload" | "part" | "partial" | "download" if self.days(n) >= 3 => partial.push(self.found(id, "Never finished".into())),
                    "exe" | "msi" | "msix" | "iso" | "img" if self.days(n) >= 14 && n.size > MB && !self.in_program(id) || (n.parent == d && self.days(n) >= 14 && matches!(ix.ext(id), "exe" | "msi")) =>
                        installers.push(self.found(id, format!("{} days old", self.days(n)))),
                    _ => {}
                }
            });
            for id in ix.children(d) {
                let n = &ix.nodes[id as usize];
                if n.flags & (LINK | CLOUD | HIDDEN) != 0 || n.disk() < 5 * MB || matches!(ix.ext(id), "exe" | "msi" | "msix" | "iso" | "img" | "crdownload" | "part") { continue; }
                let mut newest = n.mtime;
                if n.is_dir() { ix.walk(id, |_, c| newest = newest.max(c.mtime)); }
                let days = self.now.saturating_sub(newest as u64) / DAY;
                if days >= 180 { stale.push(self.found(id, format!("Unchanged for {} months", days / 30))); }
            }
        }

        for (i, n) in ix.nodes.iter().enumerate() {
            let id = i as u32;
            if n.has(FREE) || n.parent == NONE || n.has(LINK) { continue; }
            let parent = &ix.nodes[n.parent as usize];

            // Things a build tool can recreate, in projects nobody has touched for a while.
            if n.is_dir() && n.size > 20 * MB && !parent.has(NOISE) {
                let low = std::str::from_utf8(ix.lower(n)).unwrap_or("");
                let unreal = matches!(low, "intermediate" | "binaries" | "deriveddatacache") && ix.children(n.parent).any(|c| ix.ext(c) == "uproject");
                let made = matches!(low, "node_modules" | ".venv" | ".gradle" | ".next" | "__pycache__" | ".tox") || (low == "target" && n.has(OPAQUE));
                if unreal || made {
                    let mut newest = 0;
                    ix.walk(n.parent, |_, c| if !c.is_dir() { newest = newest.max(c.mtime) });
                    let days = self.now.saturating_sub(newest as u64) / DAY;
                    if days >= 45 { builds.push(self.found(id, format!("Project untouched for {days} days"))); }
                }
            }
            if n.has(NOISE) || n.has(CLOUD) { continue; }

            if n.is_dir() {
                // The top of an empty tree, outside anything that may rely on it existing.
                if n.files == 0 && (parent.files > 0 || parent.parent == NONE) && parent.parent != NONE && Some(n.parent) != self.home
                    && n.flags & HIDDEN == 0 && self.days(n) >= 7 && empty.len() < MAX_ITEMS && !self.in_project(id) && !self.in_program(id) {
                    empty.push(self.found(id, if n.dirs > 0 { format!("{} empty folders inside", n.dirs) } else { String::new() }));
                }
                continue;
            }
            if n.kind == 10 && n.size > 5 * MB {
                let low = std::str::from_utf8(ix.lower(n)).unwrap_or("");
                let stem = low.rsplit_once('.').map_or(low, |x| x.0).trim_end_matches(".tar");
                if let Some(dir) = ix.child(n.parent, stem).map(|c| &ix.nodes[c as usize]) {
                    // Unpacked for real: the folder should hold about as much as the archive.
                    if dir.is_dir() && dir.size > n.size / 2 { unpacked.push(self.found(id, format!("Unpacked next to it in “{stem}”"))); }
                }
            }
            if n.size >= 500 * MB && self.days(n) > 365 && !self.in_program(id) && !self.in_project(id) {
                big.push(self.found(id, format!("Unchanged for {:.1} years", self.days(n) as f32 / 365.0)));
            }
        }

        let c = Category::new;
        vec![
            c("installers", "review", "Installers and disc images", "Setup files in Downloads, two weeks or older. You rarely need them once the program is installed.", installers),
            c("unpacked", "review", "Archives you already unpacked", "The folder with the contents sits right next to the archive.", unpacked),
            c("partial", "review", "Unfinished downloads", "Downloads that stopped halfway and cannot be opened.", partial),
            c("builds", "review", "Build files of idle projects", "node_modules, build output and virtual environments. Reinstall or rebuild when you return to the project.", builds),
            c("downloads", "review", "Old downloads", "Sitting in Downloads, unchanged for six months or more.", stale),
            c("big", "review", "Large files you have not touched", "Over 500 MB and unchanged for more than a year.", big),
            c("empty", "review", "Empty folders", "Nothing inside, not even in subfolders. Folders of programs and projects are left out.", empty),
        ]
    }
}

/* ------------------------------------- endpoints --------------------------------- */

/// `quiet` is set when the app prepares the page ahead of time: nobody is waiting for it.
#[derive(Deserialize)]
pub struct ScanQ { quiet: Option<u8> }

pub async fn scan(State(st): State<St>, Query(q): Query<ScanQ>) -> ApiResult<Json<Value>> {
    blocking(move || {
        let env = Env::real().ok_or_else(|| ApiError::internal("Your user folder could not be found"))?;
        let safe = safe_categories(&env, q.quiet == Some(1));
        let (bin_size, bin_items) = sys::recycle_bin();
        let review: Vec<Category> = {
            let ix = st.idx.read();
            Look::new(&ix, &env, now_secs()).categories().into_iter().filter(|c| c.count > 0).collect()
        };
        Ok(Json(json!({
            "safe": safe, "review": review, "bin": { "size": bin_size, "count": bin_items },
            "ready": st.idx.finished_at.load(Ordering::Relaxed) != 0,
        })))
    })
    .await
}

#[derive(Deserialize)]
pub struct PurgeReq { ids: Vec<String> }

/// Clears safe categories for good. Takes category names only; paths are worked out here.
pub async fn run(State(st): State<St>, Json(req): Json<PurgeReq>) -> ApiResult<Json<Value>> {
    let ids: Vec<&'static str> = SAFE.iter().map(|s| s.0).filter(|s| req.ids.iter().any(|i| i == s)).collect();
    let bin = req.ids.iter().any(|i| i == "bin");
    if ids.is_empty() && !bin { return Err(ApiError::bad("Nothing to clean")); }
    let env = Env::real().ok_or_else(|| ApiError::internal("Your user folder could not be found"))?;
    let job = st.jobs.create("cleanup", "Cleaning up");
    let id = job.id;
    tokio::task::spawn_blocking(move || {
        let mut freed = 0;
        for id in ids {
            for t in safe_targets(id, &env) {
                job.set_current(&display_path(&t));
                freed += purge(&t, id != "temp", &job);
                if let Some(p) = t.parent() { st.idx.mark(p.to_path_buf(), Duration::ZERO); }
            }
        }
        let mut error = None;
        if bin && !job.cancelled() {
            job.set_current("Recycle Bin");
            let (size, count) = sys::recycle_bin();
            if count > 0 { match sys::empty_recycle_bin() { Ok(()) => freed += size, Err(e) => error = Some(format!("The Recycle Bin could not be emptied: {e}")) } }
        }
        job.set_result(json!({ "freed": freed }));
        match error { Some(e) => job.finish_err(e), None if job.cancelled() => job.finish_cancelled(), None => job.finish_ok() }
    });
    Ok(Json(json!({ "id": id })))
}

#[cfg(test)]
mod tests {
    use super::*;
    const NOW: u64 = 1_800_000_000;

    fn f(name: &str, mb: u64, days: u64) -> Item { Item { name: name.into(), size: mb * MB, mtime: (NOW - days * DAY) as u32, ..Default::default() } }
    fn d(name: &str, days: u64) -> Item { Item { name: name.into(), dir: true, mtime: (NOW - days * DAY) as u32, ..Default::default() } }

    #[cfg(windows)]
    #[test]
    fn suggests_only_what_it_should() {
        let env = Env { home: "C:\\Users\\me".into(), local: "C:\\Users\\me\\AppData\\Local".into(), roaming: "C:\\Users\\me\\AppData\\Roaming".into(), temp: "C:\\T".into(),
            downloads: "C:\\Users\\me\\Downloads".into(), desktop: "C:\\Users\\me\\Desktop".into(), documents: "C:\\Users\\me\\Documents".into() };
        let mut ix = Index::default();
        ix.add_root("C:\\");
        let mut put = |p: &str, items: &[Item]| { let id = ix.ensure(p).unwrap(); ix.sync(id, items); };
        put("C:\\Users\\me", &[d("Downloads", 1), d("Code", 1), d("Videos", 1), d("Game", 1), d("Saved Games", 99), d("AppData", 1)]);
        put("C:\\Users\\me\\Downloads", &[f("setup.exe", 50, 30), f("new.exe", 50, 2), f("film.crdownload", 10, 9), f("Pack.zip", 100, 20), d("Pack", 20), f("thesis.pdf", 9, 300), d("unfinished", 20)]);
        put("C:\\Users\\me\\Downloads\\Pack", &[f("all.bin", 180, 20)]);
        put("C:\\Users\\me\\Videos", &[f("wedding.mp4", 3000, 900), f("yesterday.mp4", 3000, 1), d("Empty", 30), d("Fresh", 1)]);
        put("C:\\Users\\me\\Game", &[f("game.exe", 5, 900), f("assets.pak", 9000, 900), d("logs", 900)]);
        put("C:\\Users\\me\\Code", &[d("old", 1), d("live", 1), f("x.txt", 1, 1)]);
        for (p, days) in [("old", 100), ("live", 3)] {
            put(&format!("C:\\Users\\me\\Code\\{p}"), &[f("index.js", 1, days), d("node_modules", days), d(".git", days), d("hollow", 90)]);
        }
        put("C:\\Users\\me\\AppData", &[d("Void", 90), f("huge.bin", 5000, 900)]);
        for p in ["old", "live"] { let id = ix.find(&format!("C:\\Users\\me\\Code\\{p}\\node_modules")).unwrap(); ix.set_opaque(id, 300 * MB, 9000, 900); }

        let cats = Look::new(&ix, &env, NOW).categories();
        let names = |id: &str| { let mut v: Vec<String> = cats.iter().find(|c| c.id == id).unwrap().items.iter().map(|i| i.path.rsplit('\\').take(2).collect::<Vec<_>>().join("<")).collect(); v.sort(); v };
        assert_eq!(names("installers"), ["setup.exe<Downloads"]);
        assert_eq!(names("partial"), ["film.crdownload<Downloads"]);
        assert_eq!(names("unpacked"), ["Pack.zip<Downloads"]);
        assert_eq!(names("downloads"), ["thesis.pdf<Downloads"]);
        assert_eq!(names("big"), ["wedding.mp4<Videos"], "game files and app data are not suggested");
        assert_eq!(names("builds"), ["node_modules<old"], "active projects and .git are left alone");
        assert_eq!(names("empty"), ["Empty<Videos", "unfinished<Downloads"]);
    }

    /// Runs the real deletion code, but only inside a sandbox it creates.
    #[test]
    fn purge_stays_inside_its_folders() {
        let base = std::env::temp_dir().join(format!("rsx-clean-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let env = Env { home: base.join("home"), local: base.join("local"), roaming: base.join("roaming"), temp: base.join("temp"), downloads: base.join("dl"), desktop: base.join("desk"), documents: base.join("docs") };
        let write = |p: PathBuf| { fs::create_dir_all(p.parent().unwrap()).unwrap(); fs::write(p, vec![1u8; 4096]).unwrap(); };
        write(env.roaming.join("Chatty/Code Cache/js/a"));
        write(env.roaming.join("Chatty/Cache/Cache_Data/f_1"));
        write(env.roaming.join("Chatty/Local Storage/keep"));
        write(env.roaming.join("Photos/Cache/original.raw"));
        write(env.local.join("CrashDumps/app.dmp"));
        write(env.temp.join("fresh/new.tmp"));

        let caches = safe_targets("caches", &env);
        assert_eq!(caches.len(), 2, "{caches:?}");
        assert!(safe_targets("temp", &env).is_empty(), "files from today stay");
        assert!(safe_targets("../../anything", &env).is_empty());

        let job = Jobs::new().create("cleanup", "test");
        let freed: u64 = caches.iter().map(|c| purge(c, true, &job)).sum();
        assert_eq!(freed, 8192);
        assert!(env.roaming.join("Chatty/Cache").is_dir());
        assert!(env.roaming.join("Chatty/Local Storage/keep").is_file());
        assert!(env.roaming.join("Photos/Cache/original.raw").is_file(), "a folder merely called Cache is not a cache");
        #[cfg(windows)]
        {
            // A junction inside a cache must not lead the deletion somewhere else.
            write(env.home.join("precious.txt"));
            let slashes = |p: PathBuf| PathBuf::from(p.to_string_lossy().replace('/', "\\")); // or mklink reads options
            let link = slashes(env.roaming.join("Chatty/Cache/link"));
            let ok = std::process::Command::new("cmd").args(["/C", "mklink", "/J"]).arg(&link).arg(slashes(env.home.clone())).output().unwrap().status.success();
            assert!(ok);
            purge(&env.roaming.join("Chatty/Cache"), true, &job);
            assert!(env.home.join("precious.txt").is_file());
            fs::remove_dir(&link).unwrap();
        }
        fs::remove_dir_all(&base).unwrap();
    }
}
