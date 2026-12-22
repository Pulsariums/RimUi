# RimUI

> A fast, dark, industrial desktop mod manager for RimWorld — **Tauri 2 + TypeScript + Rust**.

RimUI manages 1,300+ mods on two shelves, keeps the load order dependency-aware, and combines profiles, a Steam Workshop browser and six languages in one native window. Built for large lists: scanning, sorting and rendering stay responsive.

**Language:** [English](README.md) · [Türkçe](README.tr.md) · [Deutsch](README.de.md) · [Français](README.fr.md) · [Español](README.es.md) · [Русский](README.ru.md)

## Download

Get the portable Windows x64 ZIP from the [latest release](https://github.com/Pulsariums/RimUi/releases/latest), extract it and run `RimUI.exe`. No installer. Requires Microsoft Edge WebView2 Runtime (usually preinstalled on Windows 10/11).

Linux x64: download the `.AppImage`, make it executable (`chmod +x`) and run it, or install the `.deb`. SteamCMD needs 32-bit libraries (`lib32gcc-s1` on Debian/Ubuntu).

## Updates

RimUI checks for a new release on startup and under Settings → About. **Install and restart** downloads it, verifies its SHA-256 and restarts the app (Windows and AppImage; `.deb` opens the download page). Versions 1.0.9 and older must be replaced once by hand.

## Screenshots

![Main screen — command center, both shelves, mod detail](docs/screenshots/main-en.png)

| Settings | Steam Workshop |
|---|---|
| ![Settings — language, paths, download method](docs/screenshots/settings-en.png) | ![Steam Workshop — browser, detail view, download queue](docs/screenshots/steamcmd-en.png) |

## Features

- **Two shelves** — Library (passive) ↔ active load order; drag and drop with an orange insertion marker.
- **Search and filters** — full-text search, source filter (All / Workshop / Local / External / DLC / Dead), RimWorld version filter, and sorting by load order, name, author, last modified or dependency count.
- **Profiles (presets)** — create, save, apply, duplicate, rename, delete; the working copy stays separate from Default; import/export as `.rimui` (groups + mod files), `.rml`, `ModsConfig.xml`, `.txt`.
- **Dependency-aware sorting** — mod rules (`About.xml`), RimSort community rules and dependencies in one graph; a correct list is left unchanged and conflicting rules are skipped.
- **Save and Launch** — Default is the game's own list and changes only when you save; presets save every change by themselves. You can arrange a preset however you like: the game's load order is computed separately. Launch saves and starts the game.
- **Error reports** — reads RimWorld's logs, names the responsible mods and explains each problem.
- **Five themes** — blue, graphite, forest, paper and ice.
- **Validate sorting** — success toast; a missing-dependency dialog activates what is already in the library and downloads the rest from the Workshop (DLC badge included); cycle errors; order violations with a SORT suggestion.
- **Undo / Redo** — persistent history, 30 steps by default.
- **Steam Workshop** — search (trending on an empty query), filters, cached details, gallery lightbox with wheel zoom and drag, batch queue, 1–100 concurrent downloads (3 by default), updates tab.
- **Library** — every mod on disk in one window: add by dropping folders or ZIPs, pack selected mods or a whole preset into a ZIP, group, favorite, delete to the recycle bin, and see which Workshop mods have updates.
- **Download methods** — SteamCMD (embedded bootstrap, anonymous) or the Steam client (Steam running + RimWorld license required); a missing license produces a clear error.
- **Path detection** — Steam registry + `libraryfolders.vdf`, Epic manifests, GOG registry, Heroic, standard Linux paths, limited program scan; the picker never opens a wrong "Documents" folder.
- **Performance** — single-flight scan in Rust + 10-second cache + SQLite metadata cache; diff rendering in the UI; duplicate scans are blocked.
- **Six languages** — the selected language applies to every window instantly; `document.lang` drives correct casing.
- **Separate windows** — Settings and SteamCMD have their own windows; reopening brings the existing one to the front.

## Setup (developer)

```bash
npm install
npm run tauri dev
npm run build
npm run tauri build
```

Requirements: Node.js 18+, Rust stable, Tauri v2 prerequisites (Windows: WebView2 + MSVC), and internet access for the Workshop.

## Usage

1. On first launch, let paths auto-detect or pick them manually.
2. Drag mods from the library to the active shelf, or double-click.
3. Press SORT to order by dependencies; use VALIDATE to check the list.
4. Press SAVE to write the load order to the game files; press LAUNCH to write the active workspace to `ModsConfig.xml` and Default, then start the game.
5. Create a profile, save it, export it when needed.
6. Library → Workshop → add to queue → download.

LAUNCH does not sort. Sorting is always a separate SORT action.

## Architecture

```
src/                 TypeScript frontend
  components/        mod-list, shared
  store/             modStore, profileStore, settingsStore
  services/          modService, i18nService, windowManager
  windows/           steamcmd, settings
src-tauri/src/       Rust
  mod_engine/        xml_parser, sorter, dependency, orchestrator, safe_path
  data_store/        cache (SQLite), profile (JSON)
  path_detect.rs     Steam/Epic/GOG/Heroic/Linux path detection
  steamcmd.rs        SteamCMD download/update
  steamworks_dl.rs   Steam client download
  workshop.rs        Workshop search/details/translation
tools/               small Rust helper tools
```

## SteamCMD & Workshop notes

- The bootstrap is embedded in the binary; it is installed automatically on the first download (about 775 KB zipped, about 158 MB on first launch). An existing `steamcmd.exe` can be selected in Settings.
- Downloads run as `+login anonymous +workshop_download_item 294100 <id>`.
- Mods land directly in the RimWorld `Mods` folder.
- The Steam client method works only while Steam is running and the account owns RimWorld.
- Search and details need no API key: the Steam community page is scraped and an embedded JSON index is read.

## License

MIT
