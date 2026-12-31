# RSExplorer

A file explorer for Windows that replaces Windows Explorer: instant search across the whole PC,
folder sizes everywhere, videos and pictures that open the moment you click them, and a clean-up
page that knows what is safe to remove.

## Install

Build the installer (needs [Rust](https://rustup.rs) and nothing else):

```powershell
.\build.ps1
```

This creates `dist\RSExplorer-Setup.exe`. It installs for the current user, needs no administrator
rights, and can make RSExplorer the program that opens folders and answers Win+E. Uninstall from
*Installed apps* in Windows Settings; folders then open in Windows Explorer again.

As the folder program it takes over folders, drives, This PC, *Show in folder* and Win+E. The taskbar
and desktop stay Windows' own, as do Control Panel, the Recycle Bin, phones and file dialogs.
*Show in folder* opens the folder, without the file selected.

The installer is not code-signed, so Windows SmartScreen may ask once: *More info*, *Run anyway*.

## Updates

RSExplorer looks for a new [release](https://github.com/rdouda/RSExplorer/releases) every six hours,
downloads it in the background and checks it against the SHA-256 GitHub lists. It installs itself
while the window is closed and the player is empty, or when you quit, then shows what changed. The
request to GitHub carries nothing about you or your files. *Settings, About* has the switch and a
button to check at once.

## What it does

**Win+E**
- A small window in the middle of the screen: recent files and folders, and search, all from the
  keyboard. `Enter` straight away opens RSExplorer; on a result it opens that, `Ctrl+Enter` shows in the folder, `Shift+Enter` shows all results in
  RSExplorer, `Ctrl+O` opens RSExplorer, `Esc` closes. Needs *Use for folders and Win+E*.

**Search**
- `Ctrl+K` in the app, or `Ctrl+Alt+Space` in any program: files, folders, programs and commands,
  as you type. The best match comes first; files you open often rank higher, files that belong to
  apps rank lower.
- Every word may match the name or a folder above it: `work invoice`. Narrow down with `type:video`,
  `.pdf`, `size:>1gb`, `modified:week`, `in:downloads`, `-draft`, `"exact words"`.
- Search inside files, plain text or regex.

**Preview**
- Double-click a video, song, picture or PDF and it opens at once, in the window. Videos continue
  where you left off. `Enter` hands the file to the default program instead.
- `Space` previews anything: code, Markdown, CSV, JSON, ZIP contents, hex.
- Rest the mouse on a video tile and move sideways to skim through it.
- Thumbnails for everything Windows has one for.
- Archives open like folders: ZIP, 7z, RAR, TAR (also GZ, BZ2, XZ, ZST), CAB, LZH and ISO. Open a file
  straight from the archive, or extract one item or all of it. Archives with a password are not supported.
- `Ctrl+E` edits a text file, with the other files of the folder beside it. Encoding and line endings are kept, and a file that another program changed
  in the meantime is not overwritten without asking.

**Everyday work**
- Tabs, breadcrumbs, folder tree, pinned and recent folders, colour labels and stars.
- Split view with tabs on each side: drag tabs and files between them, or drop a tab on the left or right
  edge to split the window. `F6` switches sides, `Ctrl+Alt+→` moves the tab over.
- Recycle Bin in the sidebar: restore, delete for good, or empty it.
- Six light and eight dark looks, thirteen accent colours.
- More windows: start RSExplorer again or drag a tab out of the tab strip.
- Copy and paste with every other program, drag files in and out, paste a screenshot as a file.
- Undo and redo for rename, move, copy, create, delete and compress. Bulk rename with preview.
- The full Windows right-click menu under *More Windows options*, for 7-Zip, Git and the rest.

**Storage**
- Every folder shows its size, all the time.
- *Overview*: what fills each drive, the biggest folders and files, and what grew in the last week.
- *Storage*: a two-level map of any folder, coloured by what is inside.
- *Cleanup*: caches and temporary files in one click; installers, unpacked archives, build files of
  idle projects, old downloads, forgotten large files and duplicates to look through.

Press `?` for all keyboard shortcuts.

## How the index works

There is nothing to configure. All fixed drives are indexed, except Windows' own files. Contents of
package and cache folders (`node_modules`, `.git`, browser caches…) are measured but not listed.

- The index is a compact tree in memory (`fsindex.rs`), saved to one file. A search is a parallel
  scan of all names.
- One watcher per drive waits for change notifications from Windows, so a new file is searchable
  after a second or two and an idle PC costs nothing.
- Two background threads do the reading, at the lowest CPU and disk priority. The first pass uses
  up to one core: a few minutes per million files on an SSD, much longer on a
  hard disk. Your own folders come first. Later passes use up to a quarter of one core, or more when you are away. It stops for
  full-screen games and battery saver.
- USB disks are indexed while connected but not watched, so *Safely remove* keeps working.

## What cleanup will and will not do

- *Safe to remove* only covers folders the app works out itself: temporary files older than two
  days and older than the last restart, browser and app caches recognised by their layout, shader
  caches, package download caches, crash dumps. These are deleted for good. Apps that are running
  are skipped, and links are never followed.
- Everything else is a suggestion about your own files. Nothing is ticked for you, and what you pick
  goes to the Recycle Bin. Files that belong to programs, games and code projects are left out.
- Duplicates are compared by content (SHA-256). One copy always stays.

## Development

```
cargo run                       # debug build; reads static/ from disk, so Ctrl+R shows UI edits
cargo run -- --serve            # no window: prints an address to open in a browser
cargo test
```

`RSX_DATA_DIR` points the app at another data folder. Other switches: `--no-index`, `--port=9000`,
`--hidden`, `--quit`, and a path to open.

```
src/
  main.rs         start-up
  app.rs          command line, single instance, uninstall
  shell.rs        borderless window, tray, global hotkey, drag and drop with other programs
  sys.rs          everything else that calls Windows: clipboard, thumbnails, drives, shell menu
  integration.rs  registry entries for folders, Win+E, right-click menu (shared with the installer)
  server.rs       routes and request guard
  fsindex.rs      the in-memory index
  indexer.rs      crawler, watchers, pacing
  search.rs       query language and ranking
  analyze.rs      storage map, overview, duplicates, search inside files
  cleanup.rs      clean-up suggestions
  archive.rs      looking into and unpacking archives (ZIP itself, the rest through Windows' libarchive)
  recycle.rs      the Recycle Bin: list, restore, delete for good
  update.rs       updates from GitHub Releases
  browse.rs, files.rs, ops.rs   folders, file contents, copy/move/delete jobs
static/           the UI: Preact, no build step
installer/        RSExplorer-Setup.exe
```

### Releasing

1. Set the new version in `Cargo.toml` and `installer/Cargo.toml`, and describe it in `CHANGELOG.md`.
2. Commit, then `git tag v1.0.7` and `git push origin main v1.0.7`.

GitHub tests, builds and publishes it (`.github/workflows/release.yml`).

## Security

The UI talks to a server on 127.0.0.1. Every request needs a secret that changes on each start and
is only given to the app's own window, so web pages, other programs and other users of the PC get
nothing. Local HTML and SVG files are previewed in a sandbox. Archives are extracted with zip-slip
protection.

## Data

Settings, labels, the index and the thumbnail cache live in `%LOCALAPPDATA%\rsexplorer`. Deleting
that folder resets the app.
