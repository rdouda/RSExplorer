# Files — a local web file explorer

A fast, local-only file browser built with Rust (Axum) and a hand-written UI.
It indexes file metadata into SQLite, so browsing, search, statistics and
extension breakdowns stay instant even on large disks.

## Run

```powershell
cargo run --release
```

Open <http://127.0.0.1:8787>. The server binds to localhost only.

Optional: set `PORT` to change the port. The index database lives in
`%LOCALAPPDATA%\file-explorer\index.db` (or `$XDG_DATA_HOME/file-explorer/index.db`).

## Features

- Browse drives, folders and files with sizes, modified dates and types
- List and grid views, sorting, keyboard navigation, history (back/forward)
- Preview text, images, audio, video and PDF files in the details pane
- Open files with their default application and reveal items in Windows Explorer
- Full-text file name search with filters:
  - extensions discovered from the index (no hardcoded list)
  - custom extension input for ad-hoc filtering
  - `*.png`, `.png` or `ext:png,jpg` shorthand in the search box
  - item kind, size range, modified time and search scope
- SQLite-backed metadata index with background indexing and live progress
- Per-folder summaries and a global overview: totals, extension breakdown,
  largest files, recently modified files
- Drives panel with free/used space
- Automatic light and dark theme

## How indexing works

1. Click **Index folder** and pick a folder (a whole drive works too).
2. The server walks it with `walkdir` and upserts path, name, parent,
   extension, size and mtime into SQLite (batched transactions, WAL mode).
3. Search, extension statistics and folder summaries read from the index.
4. Folder browsing always reads the filesystem directly, so new or deleted
   files appear on refresh without waiting for a reindex.

New file extensions need no configuration: the extension list, filters and
icon colors are derived from what has actually been indexed.

## API

| Method | Route | Purpose |
| --- | --- | --- |
| GET | `/api/places` | Drives and quick-access folders |
| GET | `/api/browse?path=` | List a folder |
| GET | `/api/search` | Search (`q`, `ext`, `kind`, `minSize`, `maxSize`, `days`, `scope`, `sort`, `dir`) |
| GET | `/api/extensions` | Extensions present in the index |
| GET | `/api/stats?scope=` | Totals, extension breakdown, largest/recent files |
| GET | `/api/roots` | Indexed locations |
| POST | `/api/index` | Start indexing `{ "path": "..." }` |
| GET | `/api/index/status` | Indexing progress |
| POST | `/api/index/remove` | Remove a location from the index |
| GET | `/api/file/meta?path=` | File metadata and MIME type |
| GET | `/api/file/text?path=` | Text preview (first 2 MB) |
| GET | `/api/file/raw?path=` | Raw file with Range support; `download=1` forces download |
| POST | `/api/open` | Open a path with the OS default application |
| POST | `/api/reveal` | Show a path in the OS file manager |

## Security

This is a personal, localhost-only tool. There is no authentication and the
API can read any file the process can access — do not expose it to a network.
