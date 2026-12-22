# RimUI

<details name="lang" open>
<summary><b>English</b></summary>

> A fast, dark, industrial desktop mod manager for RimWorld — **Tauri 2 + TypeScript + Rust**.

RimUI manages 1,300+ mods on two shelves, keeps the load order dependency-aware, and combines profiles, a Steam Workshop browser and six languages in one native window. Built for large lists: scanning, sorting and rendering stay responsive.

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

</details>

<details name="lang">
<summary><b>Türkçe</b></summary>

> RimWorld için hızlı, koyu ve endüstriyel bir masaüstü mod yöneticisi — **Tauri 2 + TypeScript + Rust**.

RimUI 1300'den fazla modu iki rafta yönetir, yükleme sırasını bağımlılıklara göre korur; profil, Steam Atölye tarayıcısı ve altı dili tek bir yerel pencerede birleştirir. Büyük listeler için tasarlandı: tarama, sıralama ve çizim akıcı kalır.

## İndirme

[Son sürümden](https://github.com/Pulsariums/RimUi/releases/latest) Windows x64 portable ZIP'i indir, aç ve `RimUI.exe` dosyasını çalıştır. Kurulum yok. Microsoft Edge WebView2 Runtime gerekir (Windows 10/11'de genellikle kurulu gelir).

## Güncellemeler

1.0.6'dan sonraki sürümler açılışta ve Ayarlar → Hakkında bölümünde yeni sürümü denetler. Tek tıkla kurulum henüz etkin değil; o zamana kadar yeni ZIP'i sürümler sayfasından indir.

## Ekran Görüntüleri

![Ana ekran — komut merkezi, iki raf, mod detayı](docs/screenshots/main-en.png)

| Ayarlar | Steam Atölye |
|---|---|
| ![Ayarlar — dil, yollar, indirme yöntemi](docs/screenshots/settings-en.png) | ![Steam Atölye — tarayıcı, detay, indirme kuyruğu](docs/screenshots/steamcmd-en.png) |

## Özellikler

- **İki raf** — Kütüphane (pasif) ↔ aktif yükleme sırası; bırakma aralığını gösteren turuncu çizgiyle sürükle-bırak.
- **Arama ve filtreler** — tam metin arama, kaynak filtresi (Tümü / Atölye / Yerel / Harici / DLC / Ölü), RimWorld sürüm filtresi; yükleme sırası, ad, yazar, son değişiklik veya bağımlılık sayısına göre sıralama.
- **Profiller (presetler)** — oluştur, kaydet, uygula, çoğalt, yeniden adlandır, sil; çalışma kopyası Default'tan ayrı tutulur; RimSort `.rmod`, RimPy `.json`, `ModsConfig.xml` veya `.txt` içe/dışa aktarma.
- **Bağımlılık bilinçli sıralama** — RimSort 4 aşamalı sıralama + topolojik sıralama; kararlı ve deterministik sonuç, döngü tespiti.
- **Sıralamayı doğrula** — başarı toast'ı; eksik bağımlılık penceresi kütüphanedekileri aktifleştirir, kalanları Atölye'den indirir (DLC etiketi dahil); döngü hataları; sıra ihlallerinde SORT önerisi.
- **Geri Al / İleri Al** — kalıcı geçmiş, varsayılan 30 adım.
- **Steam Atölye** — arama (boş aramada trend), filtreler, önbelleklenmiş detaylar, tekerlek zoom ve sürüklemeli galeri lightbox'ı, toplu kuyruk, 1–100 eşzamanlı indirme (varsayılan 3), güncelleme sekmesi.
- **İndirme yöntemleri** — SteamCMD (gömülü bootstrap, anonim) veya Steam istemcisi (Steam açık + RimWorld lisansı gerekir); lisans yoksa net hata.
- **Yol tespiti** — Steam registry + `libraryfolders.vdf`, Epic manifest, GOG registry, Heroic, Linux standart yolları, sınırlı program taraması; seçici yanlış "Belgeler" klasörünü açmaz.
- **Performans** — Rust'ta single-flight tarama + 10 sn önbellek + SQLite metadata önbelleği; arayüzde diff render; aynı anda çift tarama engellenir.
- **Altı dil** — seçilen dil tüm pencerelere anında yayılır; `document.lang` doğru büyük/küçük harfi sağlar.
- **Ayrı pencereler** — Ayarlar ve SteamCMD kendi penceresinde açılır; tekrar açma isteği mevcut pencereyi öne getirir.

## Kurulum (geliştirici)

```bash
npm install
npm run tauri dev
npm run build
npm run tauri build
```

Gereksinimler: Node.js 18+, Rust stable, Tauri v2 ön koşulları (Windows: WebView2 + MSVC) ve Atölye için internet erişimi.

## Kullanım

1. İlk açılışta yolları otomatik tespit et veya elle seç.
2. Kütüphaneden aktif rafa sürükle ya da çift tıkla.
3. Bağımlılıklara göre sıralamak için SORT; listeyi denetlemek için VALIDATE.
4. Yükleme sırasını oyun dosyalarına yazmak için SAVE; aktif çalışma alanını `ModsConfig.xml` ve Default'a yazıp oyunu başlatmak için LAUNCH.
5. Profil oluştur, kaydet, gerektiğinde dışa aktar.
6. `[STEAMCMD]` → Keşfet → kuyruğa ekle → indir.

LAUNCH sıralama yapmaz. Sıralama her zaman ayrı bir SORT işlemidir.

## Mimari

```
src/                 TypeScript arayüz
  components/        mod-list, shared
  store/             modStore, profileStore, settingsStore
  services/          modService, i18nService, windowManager
  windows/           steamcmd, settings
src-tauri/src/       Rust
  mod_engine/        xml_parser, sorter, dependency, orchestrator, safe_path
  data_store/        cache (SQLite), profile (JSON)
  path_detect.rs     Steam/Epic/GOG/Heroic/Linux yol tespiti
  steamcmd.rs        SteamCMD indirme/güncelleme
  steamworks_dl.rs   Steam istemcisi indirme
  workshop.rs        Atölye arama/detay/çeviri
tools/               yardımcı Rust araçları
```

## SteamCMD ve Atölye notları

- Bootstrap ikiliye gömülüdür; ilk indirmede kendiliğinden kurulur (sıkıştırılmış yaklaşık 775 KB, ilk açılışta yaklaşık 158 MB). Ayarlar'dan mevcut bir `steamcmd.exe` seçilebilir.
- İndirmeler `+login anonymous +workshop_download_item 294100 <id>` ile çalışır.
- Modlar doğrudan RimWorld `Mods` klasörüne iner.
- Steam istemcisi yöntemi yalnız Steam açıkken ve hesapta RimWorld lisansı varken çalışır.
- Arama ve detay API anahtarı istemez: Steam topluluk sayfası scrape edilir, gömülü JSON dizini okunur.

## Lisans

MIT

</details>

<details name="lang">
<summary><b>Русский</b></summary>

> Быстрый, тёмный и индустриальный менеджер модов для RimWorld — **Tauri 2 + TypeScript + Rust**.

RimUI управляет 1300+ модами на двух полках, следит за порядком загрузки с учётом зависимостей и объединяет профили, браузер Мастерской Steam и шесть языков в одном нативном окне. Рассчитан на большие списки: сканирование, сортировка и отрисовка остаются отзывчивыми.

## Загрузка

Скачайте портативный ZIP для Windows x64 из [последнего релиза](https://github.com/Pulsariums/RimUi/releases/latest), распакуйте и запустите `RimUI.exe`. Установщик не нужен. Требуется Microsoft Edge WebView2 Runtime (обычно уже есть в Windows 10/11).

## Обновления

Версии после 1.0.6 проверяют наличие нового релиза при запуске и в разделе «Настройки → О программе». Установка в один клик пока не включена; скачивайте новый ZIP со страницы релизов.

## Скриншоты

![Главный экран — командный центр, две полки, детали мода](docs/screenshots/main-en.png)

| Настройки | Мастерская Steam |
|---|---|
| ![Настройки — язык, пути, способ загрузки](docs/screenshots/settings-en.png) | ![Мастерская Steam — браузер, детали, очередь загрузки](docs/screenshots/steamcmd-en.png) |

## Возможности

- **Две полки** — Библиотека (пассивная) ↔ активный порядок загрузки; перетаскивание с оранжевым маркером вставки.
- **Поиск и фильтры** — полный текст, источник (Все / Мастерская / Локальные / Внешние / DLC / Мёртвые), версия RimWorld; сортировка по порядку, имени, автору, изменению или числу зависимостей.
- **Профили (пресеты)** — создать, сохранить, применить, дублировать, переименовать, удалить; рабочая копия отдельно от Default; импорт/экспорт RimSort `.rmod`, RimPy `.json`, `ModsConfig.xml`, `.txt`.
- **Сортировка по зависимостям** — RimSort 4 уровня + топологическая сортировка; стабильный детерминированный результат, обнаружение циклов.
- **Проверка порядка** — уведомление об успехе; отсутствующие зависимости активируются из библиотеки или скачиваются (метка DLC); ошибки циклов; нарушения с предложением SORT.
- **Отмена / Повтор** — постоянная история, 30 шагов по умолчанию.
- **Мастерская Steam** — поиск (тренды при пустом запросе), фильтры, кэш деталей, лайтбокс с зумом колесом и перетаскиванием, пакетная очередь, 1–100 одновременных загрузок (по умолчанию 3), вкладка обновлений.
- **Загрузка** — SteamCMD (встроенный bootstrap, анонимно) или клиент Steam (Steam запущен + лицензия RimWorld); без лицензии понятная ошибка.
- **Пути и производительность** — Steam/Epic/GOG/Heroic/Linux, ограниченный скан программ, single-flight сканирование + кэш 10 с + SQLite, дифференциальная отрисовка; неверная папка «Документы» не открывается.
- **Шесть языков и отдельные окна** — мгновенное применение, `document.lang`; Настройки и SteamCMD в своих окнах.

## Установка (разработчик)

```bash
npm install
npm run tauri dev
npm run build
npm run tauri build
```

Требования: Node.js 18+, Rust stable, требования Tauri v2 (Windows: WebView2 + MSVC), интернет для Мастерской.

## Использование

1. При первом запуске определить пути автоматически или выбрать вручную.
2. Перетащить моды на активную полку или сделать двойной клик.
3. SORT сортирует по зависимостям; VALIDATE проверяет список.
4. SAVE записывает порядок в файлы игры; LAUNCH записывает активное рабочее пространство в `ModsConfig.xml` и Default, затем запускает игру.
5. Создать профиль, сохранить, при необходимости экспортировать.
6. `[STEAMCMD]` → Обзор → в очередь → скачать.

LAUNCH не сортирует. Сортировка всегда выполняется отдельным действием SORT.

## Архитектура

```
src/                 TypeScript-интерфейс
  components/        mod-list, shared
  store/             modStore, profileStore, settingsStore
  services/          modService, i18nService, windowManager
  windows/           steamcmd, settings
src-tauri/src/       Rust
  mod_engine/        xml_parser, sorter, dependency, orchestrator, safe_path
  data_store/        cache (SQLite), profile (JSON)
  path_detect.rs     определение путей Steam/Epic/GOG/Heroic/Linux
  steamcmd.rs        загрузка/обновление SteamCMD
  steamworks_dl.rs   загрузка через клиент Steam
  workshop.rs        поиск/детали/перевод Мастерской
tools/               вспомогательные инструменты Rust
```

## SteamCMD и Мастерская

- Bootstrap встроен в бинарник и ставится автоматически при первой загрузке (около 775 КБ в архиве, около 158 МБ при первом запуске). Существующий `steamcmd.exe` можно указать в Настройках.
- Загрузка выполняется командой `+login anonymous +workshop_download_item 294100 <id>`.
- Моды попадают прямо в папку RimWorld `Mods`.
- Способ через клиент Steam работает только при запущенном Steam и лицензии RimWorld на аккаунте.
- Поиск и детали не требуют ключа API: страница сообщества Steam скрапится, встроенный JSON-индекс читается.

## Лицензия

MIT

</details>

<details name="lang">
<summary><b>Deutsch</b></summary>

> Ein schneller, dunkler, industrieller Desktop-Mod-Manager für RimWorld — **Tauri 2 + TypeScript + Rust**.

RimUI verwaltet über 1.300 Mods auf zwei Regalen, hält die Ladereihenfolge abhängigkeitsbewusst und bündelt Profile, einen Steam-Workshop-Browser und sechs Sprachen in einem nativen Fenster. Für große Listen gebaut: Scannen, Sortieren und Rendern bleiben reaktionsschnell.

## Download

Lade das portable Windows-x64-ZIP aus dem [neuesten Release](https://github.com/Pulsariums/RimUi/releases/latest), entpacke es und starte `RimUI.exe`. Kein Installer. Benötigt die Microsoft Edge WebView2 Runtime (unter Windows 10/11 meist vorinstalliert).

## Updates

Versionen nach 1.0.6 suchen beim Start und unter Einstellungen → Über nach einem neuen Release. Die Installation per Klick ist noch nicht aktiv; lade bis dahin das neue ZIP von der Release-Seite.

## Screenshots

![Hauptbildschirm — Kommandozentrale, beide Regale, Mod-Details](docs/screenshots/main-en.png)

| Einstellungen | Steam-Workshop |
|---|---|
| ![Einstellungen — Sprache, Pfade, Download-Methode](docs/screenshots/settings-en.png) | ![Steam-Workshop — Browser, Detailansicht, Download-Warteschlange](docs/screenshots/steamcmd-en.png) |

## Funktionen

- **Zwei Regale** — Bibliothek (passiv) ↔ aktive Ladereihenfolge; Drag & Drop mit orangefarbener Einfügemarkierung.
- **Suche und Filter** — Volltextsuche, Quellenfilter (Alle / Workshop / Lokal / Extern / DLC / Defekt), RimWorld-Versionsfilter sowie Sortierung nach Ladereihenfolge, Name, Autor, letzter Änderung oder Abhängigkeitsanzahl.
- **Profile (Presets)** — erstellen, speichern, anwenden, duplizieren, umbenennen, löschen; die Arbeitskopie bleibt von Default getrennt; Import/Export als RimSort `.rmod`, RimPy `.json`, `ModsConfig.xml` oder `.txt`.
- **Abhängigkeitsbewusstes Sortieren** — RimSort 4-Tier + topologische Sortierung; stabiles, deterministisches Ergebnis und Zykluserkennung.
- **Sortierung prüfen** — Erfolgs-Toast; Dialog für fehlende Abhängigkeiten aktiviert vorhandene Mods und lädt den Rest aus dem Workshop (inkl. DLC-Kennzeichnung); Zyklusfehler; Reihenfolgeverstöße mit SORT-Empfehlung.
- **Rückgängig / Wiederholen** — persistenter Verlauf, standardmäßig 30 Schritte.
- **Steam-Workshop** — Suche (Trend bei leerer Suche), Filter, gecachte Details, Galerie-Lightbox mit Mausrad-Zoom und Ziehen, Stapelwarteschlange, 1–100 gleichzeitige Downloads (Standard 3), Updates-Tab.
- **Download-Methoden** — SteamCMD (eingebetteter Bootstrap, anonym) oder Steam-Client (Steam läuft + RimWorld-Lizenz nötig); ohne Lizenz klare Fehlermeldung.
- **Pfaderkennung** — Steam-Registry + `libraryfolders.vdf`, Epic-Manifeste, GOG-Registry, Heroic, Standardpfade unter Linux, begrenzter Programmscan; der Auswahldialog öffnet keinen falschen "Dokumente"-Ordner.
- **Leistung** — Single-Flight-Scan in Rust + 10-Sekunden-Cache + SQLite-Metadaten-Cache; Diff-Rendering in der UI; doppelte Scans werden gleichzeitig blockiert.
- **Sechs Sprachen** — die gewählte Sprache greift sofort in allen Fenstern; `document.lang` sorgt für korrekte Großschreibung.
- **Getrennte Fenster** — Einstellungen und SteamCMD haben eigene Fenster; erneutes Öffnen holt das bestehende nach vorn.

## Einrichtung (Entwickler)

```bash
npm install
npm run tauri dev
npm run build
npm run tauri build
```

Voraussetzungen: Node.js 18+, Rust stable, Tauri-v2-Voraussetzungen (Windows: WebView2 + MSVC) und Internetzugang für den Workshop.

## Verwendung

1. Beim ersten Start Pfade automatisch erkennen lassen oder manuell wählen.
2. Mods aus der Bibliothek auf das aktive Regal ziehen oder doppelklicken.
3. SORT sortiert nach Abhängigkeiten; VALIDATE prüft die Liste.
4. SAVE schreibt die Ladereihenfolge in die Spieldateien; LAUNCH schreibt den aktiven Arbeitsbereich in `ModsConfig.xml` und Default und startet dann das Spiel.
5. Profil erstellen, speichern, bei Bedarf exportieren.
6. `[STEAMCMD]` → Entdecken → zur Warteschlange → herunterladen.

LAUNCH sortiert nicht. Das Sortieren ist immer eine eigene SORT-Aktion.

## Architektur

```
src/                 TypeScript-Frontend
  components/        mod-list, shared
  store/             modStore, profileStore, settingsStore
  services/          modService, i18nService, windowManager
  windows/           steamcmd, settings
src-tauri/src/       Rust
  mod_engine/        xml_parser, sorter, dependency, orchestrator, safe_path
  data_store/        cache (SQLite), profile (JSON)
  path_detect.rs     Steam/Epic/GOG/Heroic/Linux-Pfaderkennung
  steamcmd.rs        SteamCMD Download/Update
  steamworks_dl.rs   Download über Steam-Client
  workshop.rs        Workshop-Suche/-Details/-Übersetzung
tools/               kleine Rust-Hilfstools
```

## SteamCMD und Workshop

- Der Bootstrap ist eingebettet und wird beim ersten Download automatisch installiert (etwa 775 KB gepackt, etwa 158 MB beim ersten Start). Eine vorhandene `steamcmd.exe` lässt sich in den Einstellungen auswählen.
- Downloads laufen als `+login anonymous +workshop_download_item 294100 <id>`.
- Mods landen direkt im RimWorld-Ordner `Mods`.
- Die Steam-Client-Methode funktioniert nur, solange Steam läuft und das Konto RimWorld besitzt.
- Suche und Details brauchen keinen API-Schlüssel: Die Steam-Community-Seite wird gescrapt, ein eingebetteter JSON-Index wird gelesen.

## Lizenz

MIT

</details>

<details name="lang">
<summary><b>Français</b></summary>

> Un gestionnaire de mods de bureau rapide, sombre et industriel pour RimWorld — **Tauri 2 + TypeScript + Rust**.

RimUI gère plus de 1 300 mods sur deux étagères, maintient l'ordre de chargement conscient des dépendances et réunit profils, navigateur du Workshop Steam et six langues dans une seule fenêtre native. Conçu pour les grandes listes : l'analyse, le tri et le rendu restent fluides.

## Téléchargement

Téléchargez le ZIP portable Windows x64 depuis la [dernière version](https://github.com/Pulsariums/RimUi/releases/latest), extrayez-le et lancez `RimUI.exe`. Aucun installateur. Nécessite Microsoft Edge WebView2 Runtime (généralement préinstallé sur Windows 10/11).

## Mises à jour

Les versions postérieures à la 1.0.6 recherchent une nouvelle version au démarrage et dans Paramètres → À propos. L’installation en un clic n’est pas encore active ; d’ici là, téléchargez le nouveau ZIP depuis la page des versions.

## Captures d'écran

![Écran principal — centre de commande, deux étagères, détail du mod](docs/screenshots/main-en.png)

| Paramètres | Workshop Steam |
|---|---|
| ![Paramètres — langue, chemins, méthode de téléchargement](docs/screenshots/settings-en.png) | ![Workshop Steam — navigateur, détail, file de téléchargement](docs/screenshots/steamcmd-en.png) |

## Fonctionnalités

- **Deux étagères** — Bibliothèque (passive) ↔ ordre de chargement actif ; glisser-déposer avec repère d'insertion orange.
- **Recherche et filtres** — recherche plein texte, filtre de source (Tout / Workshop / Local / Externe / DLC / Mort), filtre de version RimWorld et tri par ordre de chargement, nom, auteur, dernière modification ou nombre de dépendances.
- **Profils (presets)** — créer, enregistrer, appliquer, dupliquer, renommer, supprimer ; copie de travail séparée de Default ; import/export RimSort `.rmod`, RimPy `.json`, `ModsConfig.xml` ou `.txt`.
- **Tri conscient des dépendances** — RimSort 4 niveaux + tri topologique ; résultat stable et déterministe, détection des cycles.
- **Valider le tri** — toast de succès ; fenêtre des dépendances manquantes qui active les mods présents et télécharge les autres depuis le Workshop (badge DLC inclus) ; erreurs de cycle ; violations d'ordre avec suggestion SORT.
- **Annuler / Rétablir** — historique persistant, 30 étapes par défaut.
- **Workshop Steam** — recherche (tendances si la recherche est vide), filtres, détails en cache, lightbox de galerie avec zoom molette et glisser, file groupée, 1–100 téléchargements simultanés (3 par défaut), onglet mises à jour.
- **Méthodes de téléchargement** — SteamCMD (bootstrap intégré, anonyme) ou client Steam (Steam lancé + licence RimWorld requise) ; erreur explicite sans licence.
- **Détection des chemins** — registre Steam + `libraryfolders.vdf`, manifestes Epic, registre GOG, Heroic, chemins Linux standard, analyse limitée des programmes ; le sélecteur n'ouvre pas un mauvais dossier « Documents ».
- **Performance** — analyse single-flight en Rust + cache de 10 s + cache de métadonnées SQLite ; rendu différentiel dans l'interface ; analyses simultanées bloquées.
- **Six langues** — la langue choisie s'applique instantanément à toutes les fenêtres ; `document.lang` garantit la bonne casse.
- **Fenêtres séparées** — Paramètres et SteamCMD ont leurs propres fenêtres ; une nouvelle demande met la fenêtre existante au premier plan.

## Installation (développeur)

```bash
npm install
npm run tauri dev
npm run build
npm run tauri build
```

Prérequis : Node.js 18+, Rust stable, prérequis Tauri v2 (Windows : WebView2 + MSVC) et accès Internet pour le Workshop.

## Utilisation

1. Au premier lancement, laisser détecter les chemins ou les choisir manuellement.
2. Glisser les mods de la bibliothèque vers l'étagère active, ou double-cliquer.
3. SORT trie selon les dépendances ; VALIDATE vérifie la liste.
4. SAVE écrit l'ordre de chargement dans les fichiers du jeu ; LAUNCH écrit l'espace de travail actif dans `ModsConfig.xml` et Default, puis lance le jeu.
5. Créer un profil, l'enregistrer, l'exporter si besoin.
6. `[STEAMCMD]` → Explorer → ajouter à la file → télécharger.

LAUNCH ne trie pas. Le tri reste toujours une action SORT distincte.

## Architecture

```
src/                 frontend TypeScript
  components/        mod-list, shared
  store/             modStore, profileStore, settingsStore
  services/          modService, i18nService, windowManager
  windows/           steamcmd, settings
src-tauri/src/       Rust
  mod_engine/        xml_parser, sorter, dependency, orchestrator, safe_path
  data_store/        cache (SQLite), profile (JSON)
  path_detect.rs     détection des chemins Steam/Epic/GOG/Heroic/Linux
  steamcmd.rs        téléchargement/mise à jour SteamCMD
  steamworks_dl.rs   téléchargement via le client Steam
  workshop.rs        recherche/détails/traduction du Workshop
tools/               petits outils Rust
```

## SteamCMD et Workshop

- Le bootstrap est intégré au binaire ; le premier téléchargement l'installe automatiquement (environ 775 Ko compressé, environ 158 Mo au premier lancement). Un `steamcmd.exe` existant peut être choisi dans les Paramètres.
- Les téléchargements s'exécutent via `+login anonymous +workshop_download_item 294100 <id>`.
- Les mods arrivent directement dans le dossier `Mods` de RimWorld.
- La méthode client Steam ne fonctionne que si Steam est lancé et que le compte possède RimWorld.
- La recherche et les détails ne demandent aucune clé API : la page communautaire Steam est scrapée et un index JSON intégré est lu.

## Licence

MIT

</details>

<details name="lang">
<summary><b>Español</b></summary>

> Un gestor de mods de escritorio rápido, oscuro e industrial para RimWorld — **Tauri 2 + TypeScript + Rust**.

RimUI gestiona más de 1300 mods en dos estantes, mantiene el orden de carga consciente de las dependencias y reúne perfiles, un navegador del Workshop de Steam y seis idiomas en una sola ventana nativa. Diseñado para listas grandes: el escaneo, la ordenación y el renderizado siguen siendo ágiles.

## Descarga

Descarga el ZIP portátil para Windows x64 de la [última versión](https://github.com/Pulsariums/RimUi/releases/latest), extráelo y ejecuta `RimUI.exe`. Sin instalador. Requiere Microsoft Edge WebView2 Runtime (normalmente ya instalado en Windows 10/11).

## Actualizaciones

Las versiones posteriores a la 1.0.6 buscan una nueva versión al iniciar y en Ajustes → Acerca de. La instalación con un clic aún no está activa; mientras tanto, descarga el nuevo ZIP desde la página de versiones.

## Capturas de pantalla

![Pantalla principal — centro de comando, dos estantes, detalle del mod](docs/screenshots/main-en.png)

| Ajustes | Workshop de Steam |
|---|---|
| ![Ajustes — idioma, rutas, método de descarga](docs/screenshots/settings-en.png) | ![Workshop de Steam — navegador, detalle, cola de descarga](docs/screenshots/steamcmd-en.png) |

## Funciones

- **Dos estantes** — Biblioteca (pasiva) ↔ orden de carga activo; arrastrar y soltar con marcador de inserción naranja.
- **Búsqueda y filtros** — búsqueda de texto completo, filtro de origen (Todo / Workshop / Local / Externo / DLC / Muerto), filtro de versión de RimWorld y orden por orden de carga, nombre, autor, última modificación o número de dependencias.
- **Perfiles (presets)** — crear, guardar, aplicar, duplicar, renombrar, eliminar; copia de trabajo separada de Default; importar/exportar RimSort `.rmod`, RimPy `.json`, `ModsConfig.xml` o `.txt`.
- **Ordenación consciente de dependencias** — RimSort 4 niveles + orden topológico; resultado estable y determinista, detección de ciclos.
- **Validar orden** — aviso de éxito; diálogo de dependencias faltantes que activa las presentes y descarga el resto del Workshop (incluye etiqueta DLC); errores de ciclo; violaciones de orden con sugerencia SORT.
- **Deshacer / Rehacer** — historial persistente, 30 pasos por defecto.
- **Workshop de Steam** — búsqueda (tendencias con búsqueda vacía), filtros, detalles en caché, lightbox de galería con zoom de rueda y arrastre, cola por lotes, 1–100 descargas simultáneas (3 por defecto), pestaña de actualizaciones.
- **Métodos de descarga** — SteamCMD (bootstrap integrado, anónimo) o cliente de Steam (Steam abierto + licencia de RimWorld); sin licencia se muestra un error claro.
- **Detección de rutas** — registro de Steam + `libraryfolders.vdf`, manifiestos de Epic, registro de GOG, Heroic, rutas estándar de Linux, escaneo limitado de programas; no se abre una carpeta "Documentos" equivocada.
- **Rendimiento** — escaneo single-flight en Rust + caché de 10 s + caché de metadatos SQLite; renderizado por diferencias en la interfaz; se bloquean los escaneos duplicados.
- **Seis idiomas** — el idioma elegido se aplica al instante en todas las ventanas; `document.lang` garantiza las mayúsculas correctas.
- **Ventanas separadas** — Ajustes y SteamCMD tienen ventanas propias; al reabrir, la ventana existente pasa al frente.

## Instalación (desarrollador)

```bash
npm install
npm run tauri dev
npm run build
npm run tauri build
```

Requisitos: Node.js 18+, Rust stable, requisitos de Tauri v2 (Windows: WebView2 + MSVC) y acceso a Internet para el Workshop.

## Uso

1. En el primer inicio, deja que las rutas se detecten automáticamente o elígelas a mano.
2. Arrastra mods de la biblioteca al estante activo o haz doble clic.
3. SORT ordena por dependencias; VALIDATE revisa la lista.
4. SAVE escribe el orden de carga en los archivos del juego; LAUNCH escribe el espacio de trabajo activo en `ModsConfig.xml` y Default, y luego inicia el juego.
5. Crea un perfil, guárdalo y expórtalo si hace falta.
6. `[STEAMCMD]` → Explorar → añadir a la cola → descargar.

LAUNCH no ordena. La ordenación siempre es una acción SORT aparte.

## Arquitectura

```
src/                 frontend TypeScript
  components/        mod-list, shared
  store/             modStore, profileStore, settingsStore
  services/          modService, i18nService, windowManager
  windows/           steamcmd, settings
src-tauri/src/       Rust
  mod_engine/        xml_parser, sorter, dependency, orchestrator, safe_path
  data_store/        cache (SQLite), profile (JSON)
  path_detect.rs     detección de rutas Steam/Epic/GOG/Heroic/Linux
  steamcmd.rs        descarga/actualización de SteamCMD
  steamworks_dl.rs   descarga con el cliente de Steam
  workshop.rs        búsqueda/detalles/traducción del Workshop
tools/               pequeñas herramientas Rust
```

## SteamCMD y Workshop

- El bootstrap está integrado en el binario; la primera descarga lo instala automáticamente (unos 775 KB comprimido, unos 158 MB en el primer inicio). Se puede elegir un `steamcmd.exe` existente en Ajustes.
- Las descargas se ejecutan con `+login anonymous +workshop_download_item 294100 <id>`.
- Los mods llegan directamente a la carpeta `Mods` de RimWorld.
- El método del cliente de Steam solo funciona con Steam abierto y una licencia de RimWorld en la cuenta.
- La búsqueda y los detalles no necesitan clave API: se hace scrape de la página de la comunidad de Steam y se lee un índice JSON integrado.

## Licencia

MIT

</details>

