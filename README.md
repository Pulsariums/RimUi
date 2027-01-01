<p align="center">
  <img src="public/rimui-mark.svg" width="96" alt="RimUI logo" />
</p>

# RimUI

> A fast, dark, industrial desktop mod manager for RimWorld — **Tauri 2 + TypeScript + Rust**.

RimUI manages large mod lists on two shelves, keeps load order dependency-aware, and combines profiles, a mod library, error reports, a Steam Workshop browser and six languages in one native desktop window. Built for 1,300+ mod setups: scanning, sorting and rendering stay responsive.

**Language:** [English](README.md) · [Türkçe](README.tr.md) · [Deutsch](README.de.md) · [Français](README.fr.md) · [Español](README.es.md) · [Русский](README.ru.md)

## Download

Get the latest build from **[Releases](https://github.com/Pulsariums/RimUi/releases/latest)**.

- **Windows x64:** use the portable ZIP (extract and run `RimUI.exe`) or the setup file. No installer is required for the portable build.
- **Linux x64:** download the `.AppImage`, make it executable (`chmod +x`) and run it, or install the `.deb`. SteamCMD needs 32-bit libraries (`lib32gcc-s1` on Debian/Ubuntu).
- **Requirements:** Microsoft Edge WebView2 Runtime (usually preinstalled on Windows 10/11) and internet access for Workshop features.
- Release notes and SHA-256 are published on the release page.
- Builds are unsigned; Windows SmartScreen may warn on first launch.
- RimUI is single-instance: launching it again restores and focuses the existing window. Settings and SteamCMD are separate windows and reopen in front instead of duplicating.

## Updates

RimUI checks for a new release on startup and under **Settings → About**. **Install and restart** downloads it, verifies its SHA-256 and restarts the app (Windows and AppImage; `.deb` opens the download page). Versions 1.0.9 and older must be replaced once by hand.

## Screenshots

![Main screen — command center, both shelves, mod detail](docs/screenshots/main-en-v2.png)

| Settings | Steam Workshop |
|---|---|
| ![Settings — language, theme, font](docs/screenshots/settings-en-v2.png) | ![Steam Workshop — browser, detail view, download queue](docs/screenshots/steamcmd-en-v2.png) |

## Features

### Mod workspace

- **Two shelves** — Library (passive) and active load order side by side; drag and drop between shelves or within the active shelf with an orange insertion marker.
- **Search, filters and sorting** — full-text search, source filter (All / Workshop / Local / External / DLC / Dead / Scenarios), RimWorld version filter, and sorting by load order, name, author, last modified, dependency count or error state.
- **DLC handling** — official expansions get their own top group on both shelves, distinct visuals, their real names and a `DLC` badge. Expand/collapse state is kept per shelf.
- **Custom groups** — create, rename and delete groups; add or remove mods from the card menu. Groups are stored with the profile.
- **Mod details** — right-hand inspector with preview, metadata, dependencies, reverse dependents, description and last-session errors.
- **Reverse dependency count** — a card shows how many active mods depend on it; the inspector lists those dependents. Counts are calculated only inside the active list.
- **Deleted-mod ghosts** — if an active mod disappears from disk, its card stays on the active shelf as `SILINMIS`/dead. Package ID, display name and Workshop ID are remembered so the mod can be re-downloaded from the card.
- **Live refresh** — the Mods folder is rescanned when the window regains focus, every 60 seconds while visible, and from the shelf refresh button.
- **Scenario support** — scenario files are recognised, grouped separately and checked for missing content before use; they can be exported beside a mod list as `.rsc`.

### Load order, saving and launching

- **Dependency and rule engine** — parses RimWorld `About.xml` formats (`<dependencies>`, `<modDependencies>`, `<modDependenciesByVersion>`), `loadBefore` / `loadAfter`, and RimSort community rules in one graph. A list that is already correct is left unchanged; conflicting rules are skipped.
- **Deterministic sorting** — RimSort-style tiering + topological (Kahn) ordering with stable active-order tie-breaking and cycle detection.
- **Validate sorting** — checks missing dependencies, cycles and order violations. Installed-but-inactive dependencies are offered/activated; missing dependencies can be downloaded from the Workshop by Steam ID (DLC badge included).
- **Save and Launch** — **Default** is the game's own list and changes only when you save; **presets** save every change automatically, and their visible order is separate from the computed game order. **Launch** saves the workspace to `ModsConfig.xml` and Default, then starts RimWorld. While the game is running, the launch button becomes **Close game** and can stop it after confirmation.
- **Launch preflight** — missing dependencies are checked before launch; the game version is compared with mod targets and mods built for a newer game are flagged. Launching does not sort; sorting is always a separate SORT action.
- **ModsConfig watcher** — external changes to `ModsConfig.xml` are debounced and reflected in the UI. If RimWorld resets the file to Core-only after a mod loading error, RimUI keeps the current active list and shows a warning instead of wiping it.
- **Safe close flow** — closing with an unsaved Default workspace asks **Save and exit / Exit without saving / Cancel**; save and close failures are reported instead of failing silently.

### Profiles, history and library

- **Profiles (presets)** — create, save, apply, duplicate, rename and delete; the working copy is kept separate from Default.
- **Import / export** — `.rimui` (groups + mod files), readable `.rml` lists, `ModsConfig.xml` and plain `.txt`; duplicate IDs and unknown entries are resolved during import.
- **Undo / Redo** — persistent per-profile history, 30 steps by default; toolbar buttons or `Ctrl+Z`, `Ctrl+Y`, `Ctrl+Shift+Z`.
- **Library tab** — every mod on disk in one view: add by dropping folders or ZIPs, pack selected mods or a whole preset into a ZIP, group/favorite mods, delete to the recycle bin, filter duplicates / broken / outdated / removed-from-Workshop mods, and see which Workshop mods have updates.
- **Scenarios and mod packs** — scenario tab, missing-content warnings, and packing selected mods or presets.

### Error reports and log doctor

- **Log reports** — reads RimWorld's current, previous and crash logs (`Player.log`, `Player-prev.log`, crash folders), archives older sessions as ZIP files, and lists them under **Settings → Reports**.
- **Responsible mods** — errors are attributed to the mods that caused them, grouped by severity, and explained with one clear fix per error card; related errors and suspect mods are marked in the list.
- **Actions** — copy the error, open a pre-filled GitHub report, jump to the mod card, disable/delete suspects or search for a replacement for abandoned mods.
- **Memory and version explanations** — out-of-memory crashes and RimWorld 1.7-era errors are described in plain language; newer-game mods are warned about before launch.

### Steam Workshop and downloads

- **Workshop browser** — search, section and sort filters, paged results; an empty query loads the default browse list. Details are cached for 10 minutes in the window.
- **Mod detail panel** — author, rating, subscriptions, file size, last update, description, screenshot gallery with zoom/drag lightbox, translation button and **Open in Workshop**.
- **Queue with explicit start** —
  - `ADD TO QUEUE` (`KUYRUĞA EKLE`) adds a mod in **Waiting for start** (`İZİN BEKLİYOR`) state; it does not download yet.
  - `DOWNLOAD NOW` (`HEMEN İNDİR`) adds the mod and starts it immediately.
  - On the Queue tab, each waiting row has its own **START** button; `DOWNLOAD SELECTED` starts all pending rows. Rows added while a download is running join the queue.
  - Default concurrency is **1** (sequential). The 1–100 concurrent-download setting is available in Settings.
- **Hidden SteamCMD and progress** — SteamCMD runs with a hidden console; its output is captured and staging size is monitored to report percentage and speed. Progress appears per row and in the bottom global bar. The connection phase shows `CONNECTING`; percentage starts when SteamCMD begins staging files. Running downloads can be cancelled.
- **Updates tab** — installed mods are compared with Workshop metadata for current/target RimWorld versions and newer-game warnings; updates go straight into the live queue.
- **Installed/Library tab** — lists installed mods, resolves Workshop IDs, shows download status and badges for outdated, duplicate, broken or removed items.
- **Download methods** — SteamCMD (embedded bootstrap, anonymous; managed folder on first use) or the Steam client (Steam must be running and the account must own RimWorld). A missing license shows a clear error.
- **Image and detail fixes** — Workshop images are allowed from Steam CDN hosts (`steamusercontent.com`, `steamstatic.com`, `akamaihd.net`, `steamcommunity.com`); failed images become `NO IMG`; sizes use KB/MB/GB and missing vote data shows `—`.

### Settings and interface

- **Six languages** — English, Türkçe, Deutsch, Français, Español, Русский; changing the language updates every open window instantly.
- **Five themes** — Blue, Graphite, Forest, Paper and Ice.
- **Six fonts** — Inter, Segoe UI, Consolas, Candara, Permanent Marker and Comic Sans MS.
- **Paths** — Steam registry + `libraryfolders.vdf`, Epic manifests, GOG registry, Heroic, standard Linux paths and a limited program scan; manual override is always available.
- **Other settings** — download method, concurrent downloads, history limit, cache clearing, update check and About panel.
- **Separate windows** — Settings and SteamCMD open in their own Tauri windows.

### Safety and performance

- **Path guard** — mod paths are validated before launch/write/delete; only the configured Mods folder, `ModsConfig.xml` and RimUI's own data folders are touched.
- **No game-core writes** — RimUI does not modify the game's `Data/Core`, does not patch game assemblies at runtime and does not rewrite textures.
- **Fast scanning** — single-flight scan in Rust, a 10-second scan cache, SQLite metadata cache, diff-based UI rendering, throttled queue updates and a debounced `ModsConfig.xml` watcher.
- **No telemetry** — RimUI does not send analytics; network access is used for Steam Workshop pages, SteamCMD, update checks and the optional translation action.

## Usage

1. **First launch** — let RimUI auto-detect the RimWorld paths or pick them in Settings.
2. **Build the load order** — drag mods from the library shelf to the active shelf or use the card menu to activate them. DLCs stay in their own top group.
3. **Sort and validate** — press SORT to order by dependencies and rules; press VALIDATE to check missing dependencies, cycles and order violations.
4. **Save or launch** — under Default, SAVE writes the active list to `ModsConfig.xml`; LAUNCH performs the preflight, writes the workspace and starts RimWorld. Presets save their own changes automatically.
5. **Profiles and groups** — create a profile, save it, create groups, then export it as `.rimui`, `.rml`, `ModsConfig.xml` or `.txt` when needed.
6. **Repair deleted mods** — a deleted active mod remains as a ghost card; use its download button or the missing-dependency dialog.
7. **Steam Workshop** — open `[STEAMCMD]`, search or browse, then `ADD TO QUEUE` (waits for START) or `DOWNLOAD NOW` (starts immediately). Follow progress on the Queue tab.
8. **Error reports** — after a failed launch, open **Settings → Reports**, pick the session log and read the named mod / fix action.

## SteamCMD and Workshop notes

- The SteamCMD bootstrap is embedded in the binary and extracted to `%LOCALAPPDATA%\RimWorldForge\steamcmd` on first use. The first launch lets SteamCMD update itself (about 150 MB).
- A separate `steamcmd.exe` can be selected in Settings; RimUI resolves an existing installation before installing a managed copy.
- Downloads run as `+login anonymous +workshop_download_item 294100 <id> +quit` in a unique temporary work directory, then the content is moved into the configured Mods folder. Cancelling a download kills the SteamCMD process tree.
- SteamCMD prints no usable percentage for workshop downloads, so RimUI estimates progress from the staging directory and the `stage` total in SteamCMD's `content_log.txt`; the percentage is approximate. With concurrency above 1 it is an average across active items.
- Search and details need no API key: community pages are scraped and the embedded JSON index is parsed. Network access to Steam is required for search, gallery images and downloads.
- SteamCMD console windows are hidden with `CREATE_NO_WINDOW`; helper `reg` and `tasklist` calls used for path detection and Steam checks are hidden too.

## Data and files

| Item | Location |
|---|---|
| RimWorld mods | Configured Mods folder (auto-detected or set in Settings) |
| Game config | `%USERPROFILE%\AppData\LocalLow\Ludeon Studios\RimWorld by Ludeon Studios\Config\ModsConfig.xml` |
| Profiles | `%LOCALAPPDATA%\RimWorldModHelper\profiles.json` (localStorage is used as a cache) |
| Metadata cache | `%LOCALAPPDATA%\RimWorldModHelper\mods_cache.db` |
| Managed SteamCMD | `%LOCALAPPDATA%\RimWorldForge\steamcmd` |
| Archived logs | `%LOCALAPPDATA%\RimWorldForge\logs` |
| Settings and UI state | WebView localStorage (`app_settings`, language, font, theme, UI preferences) |

RimUI writes to the RimWorld config and Mods folder only when you save, apply, download or launch. Profiles and cache files stay under RimUI's own local data folders.

## Development

Requirements: Node.js 18+, Rust stable (pinned by `rust-toolchain.toml`), Tauri v2 prerequisites (Windows: MSVC build tools + WebView2; Linux: WebKitGTK, librsvg, patchelf, xdg-utils) and internet access for Workshop features.

```bash
npm install
npm run tauri dev       # run in development
npm run build           # TypeScript check + Vite production build
npm run tauri build     # native build
```

Release builds are produced by GitHub Actions (**Actions → Release → Run workflow**). The workflow builds Windows and Linux packages, creates the release and uploads the portable Windows ZIP (`RimUI-<version>-windows-x64-portable.zip`) plus the Linux `.AppImage` and `.deb`.

### Project structure

```
src/                         TypeScript frontend
  main.ts                    app controller, close flow, profiles, launching
  components/mod-list/       shelves, cards, drag & drop, detail panel
  components/shared/         Toast, ErrorModal, ConfirmModal and shared UI
  store/                     modStore, profileStore, settingsStore
  services/                  modService, modListIO, i18nService, windowManager,
                             tauriBridge, modRefStore, libraryService, updater,
                             scenarioService, replacements, gameErrors
  ui/                        appearance, themes, select, export/update dialogs
  windows/steamcmd/          Workshop browser, library, queue and progress UI
  windows/settings/          settings panes and error reports
  i18n/                      tr, en, de, fr, es, ru dictionaries
  styles/                    tokens and component styles
src-tauri/src/               Rust backend
  lib.rs                     Tauri commands, plugins, single-instance callback
  mod_engine/                xml_parser, sorter, community_rules, replacements, safe_path
  data_store/                cache (SQLite)
  path_detect.rs             Steam/Epic/GOG/Heroic/Linux path detection
  child_env.rs               hidden console process helper and process-tree kill
  steamcmd.rs                SteamCMD bootstrap, downloads, progress monitor
  steamworks_dl.rs           Steam client download
  workshop.rs                Workshop search/details/versions/translation
  game.rs, library.rs        game launch/state and library operations
  log_doctor/                RimWorld log parsing, reports and archive
  scenarios.rs               scenario recognition and validation
  self_update.rs             in-app update check and installer
  resources/steamcmd.zip     embedded SteamCMD bootstrap
src-tauri/capabilities/      Tauri ACL permissions (window close/destroy, etc.)
```

## Troubleshooting

- **SmartScreen warning** — builds are unsigned; choose "More info → Run anyway" only for files downloaded from the official Releases page.
- **SteamCMD window does not appear** — expected. SteamCMD runs hidden; watch the Queue tab and the bottom progress bar. The first run may take a while while SteamCMD updates itself.
- **Progress stays at 0 for a few seconds** — SteamCMD is connecting to Steam. The row shows `CONNECTING`; percentage begins after staging starts.
- **A dependency is missing** — run VALIDATE or LAUNCH; installed mods are auto-activated/offered, and missing ones can be downloaded by Workshop ID. If a ghost mod has no Workshop ID, its download button reports that the ID could not be resolved.
- **RimWorld reset the mod list to Core-only** — the game usually does this after a mod throws during loading. RimUI keeps the list in the UI and shows a warning; open **Settings → Reports** to see the responsible mod, disable it, then save/launch again.
- **The game will not start or crashes on load** — check Reports for the newest log; mods built for a newer RimWorld are marked before launch, and out-of-memory crashes are explained there.
- **Two windows do not open** — Settings and SteamCMD are single windows: opening them again focuses the existing window. Launching `RimUI.exe` a second time restores and focuses the main window instead of creating another instance.
- **Workshop images do not load** — check internet access to Steam's image CDN. A failed image is replaced with `NO IMG` instead of leaving a broken icon.
- **Steam client download method fails** — Steam must be running and the signed-in account must own RimWorld. Use SteamCMD if you do not want to use the Steam client.
- **Linux: SteamCMD fails to start** — install 32-bit libraries (`lib32gcc-s1` on Debian/Ubuntu) and make sure the AppImage is executable.
- **In-app update on `.deb`** — `.deb` installs open the release page instead of replacing the package automatically; download the new `.deb` from there.

## License

MIT
