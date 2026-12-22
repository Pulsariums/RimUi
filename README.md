# RimUI

> A fast, dark, industrial desktop mod manager for RimWorld — **Tauri 2 + TypeScript + Rust**.

RimUI manages 1,300+ mods on two shelves, keeps the load order dependency-aware, and combines profiles, a Steam Workshop browser and six languages in one native window. Built for large lists: scanning, sorting and rendering stay responsive.

```geojson
{"type":"FeatureCollection","features":[
{"type":"Feature","properties":{"English":"RimUI manages 1,300+ mods on two shelves, keeps the load order dependency-aware, and combines profiles, a Steam Workshop browser and six languages in one native window. Built for large lists: scanning, sorting and rendering stay responsive.","Download":"Get the portable Windows x64 ZIP from the latest release, extract it and run RimUI.exe. No installer. Requires Microsoft Edge WebView2 Runtime (usually preinstalled on Windows 10/11)."},"geometry":{"type":"Point","coordinates":[-1.5,52.5]}},
{"type":"Feature","properties":{"Türkçe":"RimUI 1300'den fazla modu iki rafta yönetir, yükleme sırasını bağımlılıklara göre korur; profil, Steam Atölye tarayıcısı ve altı dili tek bir yerel pencerede birleştirir. Büyük listeler için tasarlandı: tarama, sıralama ve çizim akıcı kalır.","İndirme":"Son sürümden Windows x64 portable ZIP'i indir, aç ve RimUI.exe dosyasını çalıştır. Kurulum yok. Microsoft Edge WebView2 Runtime gerekir (Windows 10/11'de genellikle kurulu gelir)."},"geometry":{"type":"Point","coordinates":[33,39]}},
{"type":"Feature","properties":{"Русский":"RimUI управляет 1300+ модами на двух полках, следит за порядком загрузки с учётом зависимостей и объединяет профили, браузер Мастерской Steam и шесть языков в одном нативном окне. Рассчитан на большие списки: сканирование, сортировка и отрисовка остаются отзывчивыми.","Загрузка":"Скачайте портативный ZIP для Windows x64 из последнего релиза, распакуйте и запустите RimUI.exe. Установщик не нужен. Требуется Microsoft Edge WebView2 Runtime (обычно уже есть в Windows 10/11)."},"geometry":{"type":"Point","coordinates":[37.6,55.7]}},
{"type":"Feature","properties":{"Deutsch":"RimUI verwaltet über 1.300 Mods auf zwei Regalen, hält die Ladereihenfolge abhängigkeitsbewusst und bündelt Profile, einen Steam-Workshop-Browser und sechs Sprachen in einem nativen Fenster. Für große Listen gebaut: Scannen, Sortieren und Rendern bleiben reaktionsschnell.","Download":"Lade das portable Windows-x64-ZIP aus dem neuesten Release, entpacke es und starte RimUI.exe. Kein Installer. Benötigt die Microsoft Edge WebView2 Runtime (unter Windows 10/11 meist vorinstalliert)."},"geometry":{"type":"Point","coordinates":[10.5,51]}},
{"type":"Feature","properties":{"Français":"RimUI gère plus de 1 300 mods sur deux étagères, maintient l'ordre de chargement conscient des dépendances et réunit profils, navigateur du Workshop Steam et six langues dans une seule fenêtre native. Conçu pour les grandes listes : l'analyse, le tri et le rendu restent fluides.","Téléchargement":"Téléchargez le ZIP portable Windows x64 depuis la dernière version, extrayez-le et lancez RimUI.exe. Aucun installateur. Nécessite Microsoft Edge WebView2 Runtime (généralement préinstallé sur Windows 10/11)."},"geometry":{"type":"Point","coordinates":[2.4,46.8]}},
{"type":"Feature","properties":{"Español":"RimUI gestiona más de 1300 mods en dos estantes, mantiene el orden de carga consciente de las dependencias y reúne perfiles, un navegador del Workshop de Steam y seis idiomas en una sola ventana nativa. Diseñado para listas grandes: el escaneo, la ordenación y el renderizado siguen siendo ágiles.","Descarga":"Descarga el ZIP portátil para Windows x64 de la última versión, extráelo y ejecuta RimUI.exe. Sin instalador. Requiere Microsoft Edge WebView2 Runtime (normalmente ya instalado en Windows 10/11)."},"geometry":{"type":"Point","coordinates":[-3.7,40.2]}}
]}
```

**Language:** [English](README.md) · [Türkçe](README.tr.md) · [Deutsch](README.de.md) · [Français](README.fr.md) · [Español](README.es.md) · [Русский](README.ru.md)

## Download

Get the portable Windows x64 ZIP from the [latest release](https://github.com/Pulsariums/RimUi/releases/latest), extract it and run `RimUI.exe`. No installer. Requires Microsoft Edge WebView2 Runtime (usually preinstalled on Windows 10/11).

## Updates

Versions after 1.0.6 check for a new release on startup and under Settings → About. One-click installation is not active yet; until then, download the new ZIP from the releases page.

## Screenshots

![Main screen — command center, both shelves, mod detail](docs/screenshots/main-en.png)

| Settings | Steam Workshop |
|---|---|
| ![Settings — language, paths, download method](docs/screenshots/settings-en.png) | ![Steam Workshop — browser, detail view, download queue](docs/screenshots/steamcmd-en.png) |

## Features

- **Two shelves** — Library (passive) ↔ active load order; drag and drop with an orange insertion marker.
- **Search and filters** — full-text search, source filter (All / Workshop / Local / External / DLC / Dead), RimWorld version filter, and sorting by load order, name, author, last modified or dependency count.
- **Profiles (presets)** — create, save, apply, duplicate, rename, delete; the working copy stays separate from Default; import/export as RimSort `.rmod`, RimPy `.json`, `ModsConfig.xml` or `.txt`.
- **Dependency-aware sorting** — RimSort 4-tier + topological ordering; stable, deterministic output and cycle detection.
- **Validate sorting** — success toast; a missing-dependency dialog activates what is already in the library and downloads the rest from the Workshop (DLC badge included); cycle errors; order violations with a SORT suggestion.
- **Undo / Redo** — persistent history, 30 steps by default.
- **Steam Workshop** — search (trending on an empty query), filters, cached details, gallery lightbox with wheel zoom and drag, batch queue, 1–100 concurrent downloads (3 by default), updates tab.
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
6. `[STEAMCMD]` → Browse → add to queue → download.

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
