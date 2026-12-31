//! Keeps the in-memory index in step with the disk, without anybody asking.
//!
//! * One background thread lists folders in small slices and sleeps in between. How much it
//!   sleeps depends on what the computer is doing (see `pace`).
//! * One watcher thread per drive waits in the kernel for change notifications, so an idle PC
//!   costs nothing and a new file is searchable a second or two after it appears.
//! * The index is saved to disk and loaded at start-up; a slow catch-up pass then finds
//!   whatever changed while the app was closed.

use crate::common::*;
use crate::fsindex::*;
use crate::sys;
use axum::{extract::State, response::Json};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, AtomicU8, Ordering::Relaxed},
        Condvar, Mutex, RwLock,
    },
    time::{Duration, Instant},
};

/// Start-up work waits until the window is up.
const START_DELAY: Duration = Duration::from_secs(8);
/// While running, a safety pass repeats this often.
const FULL_EVERY: u64 = 24 * 3600;
const SAVE_EVERY: Duration = Duration::from_secs(2 * 3600);
const MAX_PENDING: usize = 20_000;

pub const P_WAITING: u8 = 0;
pub const P_FIRST: u8 = 1;
pub const P_CATCHUP: u8 = 2;
pub const P_IDLE: u8 = 3;

struct Pending { due: Instant }

#[derive(Default)]
struct Queue {
    /// Folders in which something changed.
    hot: HashMap<PathBuf, Pending>,
    /// Drives whose notifications overflowed, or that just appeared.
    rescan: HashSet<String>,
}

pub struct Indexer {
    pub ix: RwLock<Index>,
    q: Mutex<Queue>,
    cv: Condvar,
    /// Package and cache folders waiting to be added up, by their own thread: one of them can
    /// take minutes, and a file the user just saved should not wait for that.
    measures: Mutex<Vec<Cold>>,
    measure_cv: Condvar,
    pub stop: AtomicBool,
    pub user_paused: AtomicBool,
    phase: AtomicU8,
    /// Why the crawler is resting, if it is: 0 no, 1 game, 2 battery, 3 user.
    resting: AtomicU8,
    visited: AtomicU64,
    pub finished_at: AtomicU64,
    current: Mutex<String>,
    file: PathBuf,
    drives: Mutex<HashMap<String, sys::Drive>>,
}

/* ------------------------------------ listing ----------------------------------- */

/// Operating system files: never indexed.
fn is_system_dir(parent: &str, name: &str) -> bool {
    let at_root = parent.len() <= 3;
    let n = name.to_ascii_lowercase();
    if at_root {
        if matches!(n.as_str(), "windows" | "windows.old" | "system volume information" | "$windows.~bt" | "$windows.~ws" | "$winreagent"
            | "$sysreset" | "recovery" | "$getcurrent" | "config.msi" | "documents and settings") { return true; }
        if let Some(root) = std::env::var_os("SystemRoot") {
            return Path::new(&root) == Path::new(parent).join(name);
        }
        return false;
    }
    n == "windowsapps" && parent.to_ascii_lowercase().ends_with(":\\program files")
}

fn is_system_file(parent: &str, name: &str) -> bool {
    parent.len() <= 3 && matches!(name.to_ascii_lowercase().as_str(), "pagefile.sys" | "hiberfil.sys" | "swapfile.sys" | "dumpstack.log" | "dumpstack.log.tmp" | "bootmgr" | "bootnxt")
}

/// Reads one folder. `None` when it cannot be opened (gone, or no access).
pub fn list_dir(path: &str, skip_system: bool) -> Option<Vec<Item>> {
    let rd = std::fs::read_dir(path).ok()?;
    let mut out = Vec::new();
    for e in rd.flatten() {
        let Ok(ft) = e.file_type() else { continue };
        let Ok(md) = e.metadata() else { continue };
        let Some(name) = e.file_name().to_str().map(str::to_string) else { continue };
        let link = ft.is_symlink();
        // Junctions and links to folders report as links, not folders.
        let dir = md.is_dir() || (link && sys::is_dir_attr(&md));
        if skip_system && ((dir && is_system_dir(path, &name)) || (!dir && is_system_file(path, &name))) { continue; }
        let mut flags = sys::attr_flags(&md);
        if link { flags |= LINK; }
        out.push(Item { name, dir, size: if dir || link { 0 } else { md.len() }, mtime: mtime_secs(&md) as u32, flags });
    }
    Some(out)
}

/// Adds up a folder without listing it in the index.
fn measure(path: &str, mut tick: impl FnMut() -> bool) -> (u64, u32, u32) {
    let (mut size, mut files, mut dirs) = (0u64, 0u32, 0u32);
    let mut stack = vec![path.to_string()];
    while let Some(p) = stack.pop() {
        if !tick() { break; }
        for it in list_dir(&p, false).unwrap_or_default() {
            if it.dir {
                dirs += 1;
                if it.flags & LINK == 0 { stack.push(join(&p, &it.name)); }
            } else {
                files += 1;
                if it.flags & CLOUD == 0 { size += it.size; }
            }
        }
    }
    (size, files, dirs)
}

pub fn join(dir: &str, name: &str) -> String { format!("{}{name}", with_sep(dir)) }

/// Scans one folder into a throw-away index, for places that are not indexed
/// (Windows itself, USB sticks, network folders, the inside of `node_modules`).
pub fn scan_once(path: &str, limit: Duration) -> (Index, bool) {
    let until = Instant::now() + limit;
    let mut ix = Index::default();
    let root = ix.add_root(path);
    let mut queue = std::collections::VecDeque::from([(root, path.to_string())]);
    let mut complete = true;
    // Breadth first, so a time-out still leaves an even picture.
    while let Some((id, p)) = queue.pop_front() {
        if Instant::now() > until { complete = false; break; }
        let Some(items) = list_dir(&p, false) else { continue };
        for (sub, _) in ix.sync(id, &items).subdirs {
            ix.nodes[sub as usize].flags &= !OPAQUE;
            let name = ix.name(sub).to_string();
            queue.push_back((sub, join(&p, &name)));
        }
    }
    (ix, complete)
}

/* ------------------------------------ pacing ------------------------------------ */

/// Share of one CPU core (and of the disk) the crawler may use right now.
struct Pacer { busy: Duration, checked: Instant, duty: f32, hdd: bool, urgent: bool }

impl Pacer {
    fn new() -> Self { Pacer { busy: Duration::ZERO, checked: Instant::now() - Duration::from_secs(60), duty: 0.2, hdd: false, urgent: false } }

    fn refresh(&mut self, ixr: &Indexer) {
        if self.checked.elapsed() < Duration::from_secs(2) { return; }
        self.checked = Instant::now();
        let (rest, duty) = pace(&sys::activity(), ixr.phase.load(Relaxed) == P_FIRST, ixr.user_paused.load(Relaxed));
        ixr.resting.store(rest, Relaxed);
        self.duty = duty;
    }

    /// Accounts for work done and sleeps off the debt.
    fn spend(&mut self, ixr: &Indexer, worked: Duration) {
        self.busy += worked;
        if self.busy < Duration::from_millis(12) { return; }
        self.refresh(ixr);
        let mut duty = self.duty;
        // Time on a spinning disk is spent waiting for its arm, not computing, and Windows
        // already lets everybody else's requests go first.
        if self.hdd && duty > 0.0 { duty = (duty * 2.0).min(0.9); }
        if self.urgent && duty > 0.0 { duty = duty.max(0.6); }
        while duty == 0.0 && !ixr.stop.load(Relaxed) {
            std::thread::sleep(Duration::from_millis(1500));
            self.refresh(ixr);
            duty = self.duty;
        }
        let pause = self.busy.as_secs_f32() * (1.0 / duty.max(0.02) - 1.0);
        self.busy = Duration::ZERO;
        std::thread::sleep(Duration::from_secs_f32(pause.min(4.0)));
    }
}

/// (why resting, duty) for the current state of the computer.
fn pace(a: &sys::Activity, first: bool, user_paused: bool) -> (u8, f32) {
    if user_paused { return (3, 0.0); }
    if a.fullscreen { return (1, 0.0); }
    if a.battery_saver { return (2, 0.0); }
    if a.on_battery { return (0, 0.08); }
    if a.idle_secs > 120 { return (0, 0.7); }
    // The first pass is worth finishing: about one core, shared by two threads at the lowest
    // priority, for a few minutes. After that there is no hurry.
    (0, if first { 0.55 } else { 0.12 })
}

/* ------------------------------------ indexer ----------------------------------- */

/// A folder to read. `urgent` ones hold something the user just made.
struct Cold { id: u32, path: String, urgent: bool }

fn hash_of(s: &str) -> u64 {
    use std::hash::{DefaultHasher, Hash, Hasher};
    let mut h = DefaultHasher::new();
    s.hash(&mut h);
    h.finish()
}

impl Indexer {
    pub fn open(data_dir: &Path) -> Self {
        let file = data_dir.join("files.idx");
        let (ix, finished) = Index::load(&file).unwrap_or_default();
        Indexer {
            ix: RwLock::new(ix),
            q: Mutex::default(),
            cv: Condvar::new(),
            measures: Mutex::default(),
            measure_cv: Condvar::new(),
            stop: AtomicBool::new(false),
            user_paused: AtomicBool::new(false),
            phase: AtomicU8::new(P_WAITING),
            resting: AtomicU8::new(0),
            visited: AtomicU64::new(0),
            finished_at: AtomicU64::new(finished),
            current: Mutex::default(),
            file,
            drives: Mutex::default(),
        }
    }

    /// Never take this lock twice on one thread, or another lock while holding it: a writer that
    /// arrives in between makes both wait forever.
    pub fn read(&self) -> std::sync::RwLockReadGuard<'_, Index> { self.ix.read().unwrap_or_else(|e| e.into_inner()) }
    fn write(&self) -> std::sync::RwLockWriteGuard<'_, Index> { self.ix.write().unwrap_or_else(|e| e.into_inner()) }

    pub fn save(&self) {
        if self.read().len() == 0 { return; }
        if let Err(e) = self.read().save(&self.file, self.finished_at.load(Relaxed)) { eprintln!("could not save the index: {e}"); }
    }

    /// Something changed in `dir`; look at it soon.
    pub fn mark(&self, dir: PathBuf, delay: Duration) {
        let due = Instant::now() + delay;
        let mut q = self.q.lock().unwrap();
        if q.hot.len() >= MAX_PENDING {
            q.hot.clear();
            let root: String = dir.to_string_lossy().chars().take(3).collect();
            q.rescan.insert(root);
        } else {
            let p = q.hot.entry(dir).or_insert(Pending { due });
            p.due = p.due.min(due);
        }
        // Only the app's own changes are worth waking up for. A build or a game update reports
        // thousands of changes a second; those are looked at together, once a second.
        if delay.is_zero() { self.cv.notify_one(); }
    }

    /// Used right after the app itself changed a folder, so the next search is already right.
    pub fn sync_now(&self, dir: &Path) {
        let p = display_path(dir);
        let Some((id, exact)) = self.read().nearest(&p) else { return };
        if !exact || self.read().nodes[id as usize].has(OPAQUE) { return; }
        let Some(items) = list_dir(&p, true) else { return };
        let new: Vec<String> = {
            let mut ix = self.write();
            // The tree may have changed while the folder was being read.
            let Some(id) = ix.covers(&p) else { return };
            let s = ix.sync(id, &items);
            s.subdirs.iter().filter(|(_, new)| *new).map(|(c, _)| ix.path(*c)).collect()
        };
        for n in new { self.mark(PathBuf::from(n), Duration::ZERO); }
    }

    pub fn touched(&self, dirs: impl IntoIterator<Item = PathBuf>) {
        let mut seen = HashSet::new();
        for d in dirs { if seen.insert(key_of(&display_path(&d))) { self.sync_now(&d); } }
    }

    /// Lists one folder and queues its sub-folders. The heart of every scan. Returns how long
    /// the folder itself took, without the pauses.
    fn visit(&self, job: &Cold, deep: bool, cold: &mut Vec<Cold>, pacer: &mut Pacer) -> Duration {
        let t = Instant::now();
        pacer.urgent = job.urgent;
        sys::background(true);
        let items = list_dir(&job.path, true);
        sys::background(false);
        let Some(items) = items else { let cost = t.elapsed(); pacer.spend(self, cost); return cost };

        // Build folders say so themselves (Cargo, Gradle, Bazel…): measure, don't list.
        if items.iter().any(|i| i.name == "CACHEDIR.TAG") {
            let cost = t.elapsed();
            self.measure_later(Cold { id: job.id, path: job.path.clone(), urgent: false });
            return cost;
        }
        let mut opaque = Vec::new();
        {
            let mut ix = self.write();
            if (job.id as usize) >= ix.nodes.len() || ix.nodes[job.id as usize].has(FREE) || ix.path(job.id) != job.path { return t.elapsed(); }
            let s = ix.sync(job.id, &items);
            for (id, new) in s.subdirs.into_iter().rev() {
                let n = ix.nodes[id as usize];
                let c = Cold { id, path: join(&job.path, ix.name(id)), urgent: job.urgent && new };
                if n.has(OPAQUE) { if n.kind == 0 { opaque.push(c); } } else if deep || new { cold.push(c); }
            }
        }
        self.visited.fetch_add(1, Relaxed);
        let cost = t.elapsed();
        pacer.spend(self, cost);
        for o in opaque { self.measure_later(o); }
        cost
    }

    fn measure_later(&self, job: Cold) {
        let mut q = self.measures.lock().unwrap();
        if !q.iter().any(|m| m.path == job.path) { q.push(job); self.measure_cv.notify_one(); }
    }

    fn measurer(&self) {
        sys::lowest_priority();
        let mut pacer = Pacer::new();
        while !self.stop.load(Relaxed) {
            let next = {
                let q = self.measures.lock().unwrap();
                let (q, _) = self.measure_cv.wait_timeout_while(q, Duration::from_secs(5), |q| q.is_empty()).unwrap();
                // It stays in the list while it is measured, so it is not queued twice.
                q.last().map(|m| Cold { id: m.id, path: m.path.clone(), urgent: false })
            };
            let Some(job) = next else { continue };
            pacer.hdd = self.drives.lock().unwrap().get(job.path.get(..3).unwrap_or("")).is_some_and(|d| d.spinning);
            self.measure(&job, &mut pacer);
            self.measures.lock().unwrap().retain(|m| m.path != job.path);
        }
    }

    fn measure(&self, job: &Cold, pacer: &mut Pacer) {
        let mut t = Instant::now();
        sys::background(true);
        let (size, files, dirs) = measure(&job.path, || {
            pacer.spend(self, t.elapsed());
            t = Instant::now();
            !self.stop.load(Relaxed)
        });
        sys::background(false);
        if self.stop.load(Relaxed) { return; }
        let mut ix = self.write();
        if (job.id as usize) < ix.nodes.len() && !ix.nodes[job.id as usize].has(FREE) && ix.path(job.id) == job.path {
            ix.set_opaque(job.id, size, files, dirs);
        }
    }

    /// Re-reads the folders that watchers reported.
    fn drain_hot(&self, cold: &mut Vec<Cold>, pacer: &mut Pacer, cool: &mut HashMap<PathBuf, Instant>) -> bool {
        let now = Instant::now();
        let ready: Vec<PathBuf> = {
            let mut q = self.q.lock().unwrap();
            // The user's own folders first, then a few of the busy ones that belong to apps.
            let (mut r, noisy): (Vec<PathBuf>, Vec<PathBuf>) = q.hot.iter().filter(|(_, p)| p.due <= now).map(|(k, _)| k.clone()).partition(|k| !is_noisy(k.to_string_lossy().get(3..).unwrap_or("")));
            r.truncate(64);
            r.extend(noisy.into_iter().take(12));
            for p in &r { q.hot.remove(p); }
            r
        };
        for dir in &ready {
            if self.stop.load(Relaxed) { return true; }
            // A folder that changes all the time (logs, browser profiles) is read at most every so often.
            if let Some(until) = cool.get(dir) {
                if *until > now { self.mark(dir.clone(), *until - now); continue; }
            }
            let path = display_path(dir);
            let hit = { let ix = self.read(); ix.nearest(&path).map(|(id, exact)| (id, exact, ix.nodes[id as usize].flags)) };
            match hit {
                Some((id, true, f)) if f & OPAQUE == 0 => {
                    let cost = self.visit(&Cold { id, path: path.clone(), urgent: f & NOISE == 0 }, false, cold, pacer);
                    let noisy = f & NOISE != 0;
                    let rest = (cost * 40).max(Duration::from_secs(if noisy { 45 } else { 2 }));
                    cool.insert(dir.clone(), now + rest);
                }
                // Not known yet: its nearest known parent will reveal it.
                Some((id, false, f)) if f & OPAQUE == 0 => {
                    let p = self.read().path(id);
                    self.visit(&Cold { id, path: p, urgent: f & NOISE == 0 }, false, cold, pacer);
                }
                // Inside a measured folder (or gone): nothing to do, and no need to ask again soon.
                _ => { cool.insert(dir.clone(), now + Duration::from_secs(60)); }
            }
        }
        if cool.len() > 4096 { cool.retain(|_, t| *t > now); }
        !ready.is_empty()
    }

    /// Adds drives that appeared, forgets the ones that were unplugged.
    fn refresh_drives(self: &std::sync::Arc<Self>) -> Vec<String> {
        let now: HashMap<String, sys::Drive> = sys::fixed_drives().into_iter().map(|d| (d.mount.clone(), d)).collect();
        let mut known = self.drives.lock().unwrap();
        let mut added = Vec::new();
        for (mount, d) in &now {
            if known.contains_key(mount) { continue; }
            self.write().add_root(mount);
            // Holding a watch on a USB disk would block "Safely remove", so those are only scanned.
            if !d.external { watch(self.clone(), mount.clone()); }
            added.push(mount.clone());
        }
        let mut ix = self.write();
        let gone: Vec<u32> = ix.roots.iter().copied().filter(|r| !now.contains_key(ix.name(*r))).collect();
        for r in gone { ix.remove_root(r); }
        drop(ix);
        *known = now;
        added.sort();
        added
    }

    /// Folders to visit for a full pass, most useful last (the stack pops from the end).
    fn plan(&self, mounts: &[String], first: bool) -> Vec<Cold> {
        let mut ix = self.write();
        let mut out = Vec::new();
        for m in mounts.iter().rev() {
            if let Some(id) = ix.find(m) { out.push(Cold { id, path: ix.path(id), urgent: false }); }
        }
        if first {
            // Make the user's own folders searchable within the first seconds.
            let home = home_dir().unwrap_or_default();
            for sub in ["", "Music", "Videos", "Pictures", "Documents", "Downloads", "Desktop"] {
                let Some(p) = (if sub.is_empty() { Some(home.clone()) } else { known_folder(sub) }).map(|p| display_path(&p)) else { continue };
                if mounts.iter().any(|m| key_of(&p).starts_with(&key_of(m))) && Path::new(&p).is_dir() {
                    if let Some(id) = ix.ensure(&p) { out.push(Cold { id, path: ix.path(id), urgent: false }); }
                }
            }
        }
        out
    }

    pub fn start(self: &std::sync::Arc<Self>, on_scan_done: impl Fn() + Send + 'static) {
        let me = self.clone();
        let _ = std::thread::Builder::new().name("indexer".into()).spawn(move || me.run(on_scan_done));
        let me = self.clone();
        let _ = std::thread::Builder::new().name("measure".into()).spawn(move || me.measurer());
    }

    fn run(self: std::sync::Arc<Self>, on_scan_done: impl Fn()) {
        sys::lowest_priority();
        let mut pacer = Pacer::new();
        let mut cold: Vec<Cold> = Vec::new();
        let mut done: HashSet<u64> = HashSet::new();
        let mut cool = HashMap::new();
        let mut scanning = false;

        let first = self.finished_at.load(Relaxed) == 0;
        let mut due = self.refresh_drives();
        if !first && !self.wait(START_DELAY) { return; }
        let mut last_drives = Instant::now();
        let mut last_save = Instant::now();
        let mut saved_rev = self.read().rev;

        while !self.stop.load(Relaxed) {
            if last_drives.elapsed() > Duration::from_secs(20) {
                last_drives = Instant::now();
                due.extend(self.refresh_drives());
                due.extend(self.q.lock().unwrap().rescan.drain());
                if !scanning && now_secs().saturating_sub(self.finished_at.load(Relaxed)) > FULL_EVERY {
                    due = self.drives.lock().unwrap().keys().cloned().collect();
                }
            }
            if !due.is_empty() && !scanning {
                due.sort(); due.dedup();
                let first = self.finished_at.load(Relaxed) == 0;
                self.phase.store(if first { P_FIRST } else { P_CATCHUP }, Relaxed);
                self.visited.store(0, Relaxed);
                cold.splice(0..0, self.plan(&due, first));
                due.clear(); done.clear();
                scanning = true;
            }

            let worked = self.drain_hot(&mut cold, &mut pacer, &mut cool);
            if let Some(job) = cold.pop() {
                // During a full pass every folder is read once, even if it was queued twice.
                if scanning && !done.insert(hash_of(&job.path)) { continue; }
                if self.visited.load(Relaxed) % 32 == 0 {
                    *self.current.lock().unwrap() = job.path.clone();
                    pacer.hdd = self.drives.lock().unwrap().get(job.path.get(..3).unwrap_or("")).is_some_and(|d| d.spinning);
                }
                self.visit(&job, scanning, &mut cold, &mut pacer);
                continue;
            }
            if scanning && self.measures.lock().unwrap().is_empty() {
                scanning = false;
                done = HashSet::new();
                self.finished_at.store(now_secs(), Relaxed);
                self.phase.store(P_IDLE, Relaxed);
                self.resting.store(0, Relaxed);
                self.save();
                last_save = Instant::now();
                saved_rev = self.read().rev;
                on_scan_done();
            }
            if last_save.elapsed() > SAVE_EVERY {
                last_save = Instant::now();
                let rev = self.read().rev;
                if rev != saved_rev { self.save(); saved_rev = rev; }
            }
            if !worked {
                // Watchers do not wake this thread, so look once a second.
                let q = self.q.lock().unwrap();
                let _ = self.cv.wait_timeout(q, Duration::from_secs(1));
            }
        }
    }

    fn wait(&self, d: Duration) -> bool {
        let until = Instant::now() + d;
        while Instant::now() < until {
            if self.stop.load(Relaxed) { return false; }
            std::thread::sleep(Duration::from_millis(200));
        }
        true
    }

    pub fn status(&self) -> Value {
        // The other locks are let go before the index is read: `refresh_drives` holds the
        // drives while it waits to write the index.
        let (used, live) = {
            let drives = self.drives.lock().unwrap();
            let used: u64 = drives.values().map(|d| d.total.saturating_sub(d.free)).sum();
            (used, drives.values().filter(|d| !d.external).map(|d| d.mount.clone()).collect::<HashSet<String>>())
        };
        let current = self.current.lock().unwrap().clone();
        let phase = self.phase.load(Relaxed);
        let ix = self.read();
        let bytes: u64 = ix.roots.iter().map(|r| ix.nodes[*r as usize].size).sum();
        let known_dirs: u64 = ix.roots.iter().map(|r| ix.nodes[*r as usize].dirs as u64).sum();
        let progress = match phase {
            P_FIRST if used > 0 => (bytes as f64 / used as f64).min(0.98),
            P_CATCHUP if known_dirs > 0 => (self.visited.load(Relaxed) as f64 / known_dirs as f64).min(0.98),
            P_IDLE => 1.0,
            _ => 0.0,
        };
        let phase_name = ["waiting", "first", "catchup", "idle"][phase.min(3) as usize];
        let resting = ["", "game", "battery", "user"][self.resting.load(Relaxed).min(3) as usize];
        json!({
            "phase": phase_name,
            "resting": resting,
            "paused": self.user_paused.load(Relaxed),
            "progress": progress,
            "items": ix.len(),
            "files": ix.roots.iter().map(|r| ix.nodes[*r as usize].files as u64).sum::<u64>(),
            "bytes": bytes,
            "ready": self.finished_at.load(Relaxed) != 0,
            "finishedAt": self.finished_at.load(Relaxed),
            "current": current,
            "memory": ix.memory(),
            "rev": ix.rev,
            "roots": ix.roots.iter().map(|r| json!({
                "path": ix.name(*r), "files": ix.nodes[*r as usize].files, "size": ix.nodes[*r as usize].size,
                "live": live.contains(ix.name(*r)),
            })).collect::<Vec<_>>(),
        })
    }
}

/// Waits for the index off the server's own threads, so a busy index cannot stall other requests.
pub async fn status(State(st): State<St>) -> ApiResult<Json<Value>> { blocking(move || Ok(Json(st.idx.status()))).await }

#[derive(serde::Deserialize)]
pub struct PauseReq { paused: bool }
pub async fn pause(State(st): State<St>, Json(req): Json<PauseReq>) -> ApiResult<Json<Value>> {
    st.idx.user_paused.store(req.paused, Relaxed);
    blocking(move || Ok(Json(st.idx.status()))).await
}

/* ------------------------------------ watching ---------------------------------- */

/// Folders of programs, by path below the drive.
fn is_noisy(rel: &str) -> bool {
    let l = rel.to_ascii_lowercase();
    l.starts_with("program") || l.contains("\\appdata\\") || l.contains("\\.") || l.starts_with('.')
}

/// How long to wait before looking at a changed folder, or `None` to ignore it.
fn reaction(rel: &str) -> Option<Duration> {
    let l = rel.to_ascii_lowercase();
    if l.starts_with("windows\\") || l == "windows" || l.starts_with("$recycle.bin") || l.starts_with("system volume information") { return None; }
    if is_noisy(rel) { return Some(Duration::from_secs(20)); }
    Some(Duration::from_millis(1200))
}

fn watch(ixr: std::sync::Arc<Indexer>, mount: String) {
    let _ = std::thread::Builder::new().name(format!("watch {mount}")).spawn(move || {
        let known = { let i = ixr.clone(); let m = mount.clone(); move || !i.stop.load(Relaxed) && i.drives.lock().unwrap().contains_key(&m) };
        std::thread::sleep(Duration::from_millis(300));
        while known() {
            let mut last = String::new();
            let r = sys::watch_changes(&mount, |rel| {
                let Some(rel) = rel else {
                    // Too much happened at once to be told about each change.
                    ixr.q.lock().unwrap().rescan.insert(mount.clone());
                    return known();
                };
                let parent = match rel.rfind('\\') { Some(i) => &rel[..i], None => "" };
                if parent == last && !parent.is_empty() { return true; }
                last = parent.to_string();
                if let Some(delay) = reaction(rel) { ixr.mark(PathBuf::from(join(&mount, parent)), delay); }
                known()
            });
            if r.is_err() { std::thread::sleep(Duration::from_secs(5)); }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn act(f: impl Fn(&mut sys::Activity)) -> sys::Activity { let mut a = sys::Activity::default(); f(&mut a); a }

    #[test]
    fn pacing_follows_the_computer() {
        assert_eq!(pace(&act(|a| a.fullscreen = true), true, false), (1, 0.0));
        assert_eq!(pace(&act(|a| a.battery_saver = true), true, false), (2, 0.0));
        assert_eq!(pace(&act(|_| ()), true, true), (3, 0.0));
        let busy = pace(&act(|_| ()), false, false).1;
        assert!(busy <= 0.15);
        assert!(pace(&act(|a| a.on_battery = true), false, false).1 < busy);
        assert!(pace(&act(|a| a.idle_secs = 600), false, false).1 > busy);
    }

    #[test]
    fn system_files_are_left_out() {
        assert!(is_system_dir("C:\\", "Windows"));
        assert!(is_system_dir("D:\\", "System Volume Information"));
        assert!(!is_system_dir("C:\\Users\\me\\", "Windows"));
        assert!(!is_system_dir("D:\\", "Games"));
        assert!(is_system_file("C:\\", "pagefile.sys"));
        assert_eq!(reaction("Windows\\Temp\\x"), None);
        assert!(reaction("Users\\me\\AppData\\Local\\x").unwrap() > reaction("Users\\me\\Desktop\\x").unwrap());
    }

    /// The status poll, the drive check and the watcher queue run at the same time all day.
    /// Taking their locks in different orders once froze the whole app.
    #[test]
    fn status_drives_and_changes_do_not_deadlock() {
        use std::sync::{mpsc, Arc};
        let dir = std::env::temp_dir().join(format!("rsx-locks-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("known")).unwrap();
        let ixr = Arc::new(Indexer::open(&dir));
        let root = display_path(&dir);
        ixr.write().add_root(&root);
        let (tx, rx) = mpsc::channel();
        let until = Instant::now() + Duration::from_secs(2);
        let spawn = |work: Box<dyn Fn(&Arc<Indexer>) + Send>| {
            let (i, tx) = (ixr.clone(), tx.clone());
            std::thread::spawn(move || { while Instant::now() < until { work(&i); } let _ = tx.send(()); });
        };
        for _ in 0..3 { spawn(Box::new(|i| { i.status(); })); }
        spawn(Box::new(|i| { i.refresh_drives(); }));
        spawn(Box::new(|i| { drop(i.write()); }));
        let changed = dir.join("known");
        spawn(Box::new(move |i| {
            i.write().add_root(&root);
            i.mark(changed.clone(), Duration::ZERO);
            i.drain_hot(&mut Vec::new(), &mut Pacer::new(), &mut HashMap::new());
        }));
        for _ in 0..6 { rx.recv_timeout(Duration::from_secs(8)).expect("the indexer is deadlocked"); }
        ixr.stop.store(true, Relaxed);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn scans_and_follows_a_real_folder() {
        let base = std::env::temp_dir().join(format!("rsx-scan-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(base.join("a/b")).unwrap();
        std::fs::write(base.join("a/b/one.txt"), b"12345").unwrap();
        let (ix, done) = scan_once(&display_path(&base), Duration::from_secs(5));
        assert!(done);
        let r = ix.nodes[ix.roots[0] as usize];
        assert_eq!((r.size, r.files, r.dirs), (5, 1, 2));
        assert!(ix.find(&display_path(&base.join("A/B/ONE.TXT"))).is_some());
        let _ = std::fs::remove_dir_all(&base);
    }
}
