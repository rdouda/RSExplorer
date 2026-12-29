# Files

A fast, local file explorer for Windows, macOS and Linux. A small Rust server does the
filesystem work; the interface is a no-build Preact app that runs in your browser (or as an
installed app window). Everything stays on your machine and listens on `127.0.0.1` only.

```
cargo run --release            # then open http://127.0.0.1:8787
cargo run --release -- --open  # …and open the browser for you
PORT=9000 cargo run --release  # use another port
```

A release build embeds the whole UI into the executable, so `target/release/file-explorer`
(`.exe` on Windows) is a single file you can copy anywhere. Debug builds read `static/`
from disk, so UI edits show up on refresh without recompiling.

**Tip:** in Chrome or Edge use *Install page as app* (or run `chrome --app=http://127.0.0.1:8787`)
to get a standalone window where Ctrl+T and Ctrl+W manage tabs instead of the browser.

## What it does

**Browsing**
- Tabs, plus a second pane for two-folder work (`Ctrl+\`). Breadcrumbs with sibling-folder menus, editable
  address bar with autocomplete, back/forward/up (mouse buttons too), lazy folder tree, pinned folders.
- Details, compact and icon views. Lists are virtualised: a folder with 50,000 entries scrolls smoothly.
  Group by type, date, size or name; resizable columns; optional folder sizes.
- Thumbnails for JPEG, PNG, GIF, WebP and BMP (EXIF-rotated, cached on disk). File icons are tinted by type.
- Folders refresh themselves when something changes on disk.

**Previews** (details pane, or Space for Quick Look)
- Images with zoom and pan, video and audio, PDFs, syntax-highlighted code with line numbers, Markdown, JSON,
  CSV tables, ZIP contents, and a hex view for anything else.

**File operations**
- Copy, cut, paste, drag and drop (same drive moves, other drive copies, Ctrl forces copy), rename in place,
  bulk rename with live preview, new folder/file, ZIP and extract, upload by dropping files or folders from the OS.
- Everything slow runs as a background job with progress and cancel. Conflicts ask once: replace, skip or keep both.
- Delete goes to the Recycle Bin/Trash. **Undo and redo** (`Ctrl+Z` / `Ctrl+Y`) cover rename, move, copy, create, delete
  (restores from the Recycle Bin on Windows and Linux) and compress.
- Colour labels and stars on any file or folder, searchable.

**Search and analysis** (built on a SQLite index you choose to build)
- `Ctrl+K` palette: files, folders you visit, and every command, fuzzy-matched. Prefix `>` for commands only.
- Name search with relevance ranking, `-exclude`, `"exact phrases"`, and filters for type, size, date and label.
- Search inside files (plain text or regex) without needing an index.
- Storage analyzer: an interactive treemap of any folder. Duplicate finder (grouped by size, then confirmed
  with SHA-256), largest files, empty folders.
- Properties with MD5/SHA-1/SHA-256 checksums.

Press `?` in the app for every keyboard shortcut.

## Layout

```
src/
  main.rs      router, request guard, embedded assets
  common.rs    state, errors, path helpers, background job registry
  browse.rs    listing, drives, autocomplete, folder tree, settings, labels
  index.rs     SQLite schema, indexer, search, stats, live index patching
  files.rs     raw streaming (Range/ETag), previews, thumbnails, hashes, upload, OS launchers
  ops.rs       copy/move/delete/rename/zip/extract jobs, Recycle Bin restore
  analyze.rs   folder sizes, usage, duplicates, empty folders, content search
static/
  index.html, css/, fonts/ (IBM Plex, bundled), vendor/preact.js (Preact + htm, ~13 KB)
  js/lib/      api client, icons, highlighter, markdown, fuzzy match, helpers
  js/state/    app + pane controllers, file operations, command registry and shortcuts
  js/ui/       components
```

There is no build step and no Node dependency. Edit a file in `static/` and refresh.

## Safety

The API only answers requests whose `Host` is this server (defeats DNS rebinding), and every
state-changing request must carry an `X-Requested-With` header, which other websites cannot send
cross-origin. Local HTML and SVG files are served with a `sandbox` CSP so a previewed page can never call the API.
Archives are extracted with zip-slip protection, and moving a folder into itself is refused.

## Data

Settings, labels and the search index live in one SQLite file (`%LOCALAPPDATA%\file-explorer\index.db`
on Windows, `~/.local/share/file-explorer/index.db` elsewhere). Thumbnails are cached beside it and pruned
after 45 days. Deleting that folder resets the app; your files are never touched by it.
