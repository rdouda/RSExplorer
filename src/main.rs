//! RSExplorer: a file explorer for Windows with instant whole-PC search.
//!
//! One process: a native borderless window (`shell.rs`) showing the web UI in `static/`, which
//! talks to a private server on 127.0.0.1 (`server.rs`). The file index lives in memory
//! (`fsindex.rs`) and is kept current by `indexer.rs`.
#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

mod analyze;
mod app;
mod archive;
mod browse;
mod cleanup;
mod common;
mod files;
mod fsindex;
mod indexer;
mod ops;
mod recycle;
mod search;
mod server;
#[cfg(windows)]
mod shell;
mod sys;
mod update;

use common::*;
use std::{path::PathBuf, sync::Arc, time::Duration};

fn data_dir() -> PathBuf {
    if let Some(d) = std::env::var_os("RSX_DATA_DIR") { return PathBuf::from(d); }
    let base = std::env::var_os("LOCALAPPDATA").or_else(|| std::env::var_os("XDG_DATA_HOME")).map(PathBuf::from)
        .or_else(|| home_dir().map(|h| h.join(".local/share"))).unwrap_or_else(|| ".".into());
    let dir = base.join("rsexplorer");
    // Settings saved under the project's first name.
    let old = base.join("file-explorer");
    if !dir.exists() && old.join("index.db").is_file() { let _ = std::fs::rename(&old, &dir); }
    dir
}

fn init_state(dir: PathBuf, token: String) -> Result<AppState, String> {
    for sub in ["", "thumbs", "tmp"] { std::fs::create_dir_all(dir.join(sub)).map_err(|e| format!("cannot create {}: {e}", dir.display()))?; }
    let db_path = dir.join("index.db");
    init_db(&open_db(&db_path).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    Ok(AppState {
        db_path,
        idx: Arc::new(indexer::Indexer::open(&dir)),
        data_dir: dir,
        jobs: Jobs::new(),
        grep_latest: Default::default(),
        thumb_gate: tokio::sync::Semaphore::new(4),
        token,
        ui: Default::default(),
        update: Default::default(),
    })
}

/// Thumbnails nobody looked at for a few weeks are dropped, so the cache cannot grow forever.
fn prune_cache(dir: PathBuf) {
    let limit = Duration::from_secs(45 * 24 * 3600);
    for sub in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        for f in std::fs::read_dir(sub.path()).into_iter().flatten().flatten() {
            let old = f.metadata().and_then(|m| m.accessed().or_else(|_| m.modified())).ok().and_then(|t| t.elapsed().ok()).is_some_and(|age| age > limit);
            if old { let _ = std::fs::remove_file(f.path()); }
        }
    }
}

/// Starts the server and returns its port. The port is stable when possible, so the window's
/// saved look survives restarts.
fn serve(rt: &tokio::runtime::Runtime, state: St, wanted: Option<u16>) -> Result<u16, String> {
    let listener = match wanted {
        Some(p) => std::net::TcpListener::bind(("127.0.0.1", p)),
        None => std::net::TcpListener::bind(("127.0.0.1", 47873)).or_else(|_| std::net::TcpListener::bind(("127.0.0.1", 0))),
    }.map_err(|e| format!("could not open a local port: {e}"))?;
    listener.set_nonblocking(true).map_err(|e| e.to_string())?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    let router = server::router(state, port);
    rt.spawn(async move {
        let l = tokio::net::TcpListener::from_std(listener).expect("listener");
        let _ = axum::serve(l, router).await;
    });
    Ok(port)
}

fn main() {
    let args = app::Args::parse(std::env::args_os().skip(1));
    let dir = data_dir();
    let _ = std::fs::create_dir_all(&dir);

    #[cfg(windows)]
    if args.uninstall { app::uninstall(&dir, args.silent); return; }

    #[cfg(windows)]
    if let Some(target) = &args.foreign { app::open_in_windows(&dir, target); return; }

    // One instance: a second launch hands its folder to the first and leaves.
    let Some(lock) = app::Instance::claim(&dir) else {
        app::hand_over(&dir, &args);
        return;
    };
    if args.quit { return; }

    let mut raw = [0u8; 24];
    getrandom::getrandom(&mut raw).expect("random numbers");
    let token: String = raw.iter().map(|b| format!("{b:02x}")).collect();

    let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(3).enable_all().build().expect("runtime");
    let started = init_state(dir, token).map(Arc::new).and_then(|s| serve(&rt, s.clone(), args.port).map(|p| (s, p)));
    let (state, port) = match started {
        Ok(x) => x,
        Err(e) => { app::fatal(&e); std::process::exit(1); }
    };
    lock.publish(port, &state.token);

    // Files that were looked at inside archives last time.
    let opened = state.data_dir.join("tmp").join(archive::OPENED);
    std::thread::spawn(move || std::fs::remove_dir_all(opened));
    let thumbs = state.data_dir.join("thumbs");
    std::thread::spawn(move || prune_cache(thumbs));
    if !args.no_index {
        let st = state.clone();
        state.idx.start(move || if let Ok(c) = open_db(&st.db_path) { analyze::record_history(&st.idx.read(), &c); });
    }

    update::start(state.clone());

    let url = format!("http://127.0.0.1:{port}/?k={}", state.token);
    #[cfg(windows)]
    if !args.serve { shell::run(state, url, args, rt, lock); }

    // No window: print the address and wait for Ctrl+C.
    println!("RSExplorer is running at {url}");
    let _ = rt.block_on(tokio::signal::ctrl_c());
    state.idx.stop.store(true, std::sync::atomic::Ordering::SeqCst);
    state.idx.save();
    drop(lock);
}
