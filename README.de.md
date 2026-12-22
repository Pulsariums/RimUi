# RimUI

> Ein schneller, dunkler, industrieller Desktop-Mod-Manager für RimWorld — **Tauri 2 + TypeScript + Rust**.

RimUI verwaltet über 1.300 Mods auf zwei Regalen, hält die Ladereihenfolge abhängigkeitsbewusst und bündelt Profile, einen Steam-Workshop-Browser und sechs Sprachen in einem nativen Fenster. Für große Listen gebaut: Scannen, Sortieren und Rendern bleiben reaktionsschnell.

**Sprache:** [English](README.md) · [Türkçe](README.tr.md) · [Deutsch](README.de.md) · [Français](README.fr.md) · [Español](README.es.md) · [Русский](README.ru.md)

## Download

Lade das portable Windows-x64-ZIP aus dem [neuesten Release](https://github.com/Pulsariums/RimUi/releases/latest), entpacke es und starte `RimUI.exe`. Kein Installer. Benötigt die Microsoft Edge WebView2 Runtime (unter Windows 10/11 meist vorinstalliert).

Linux x64: `.AppImage` herunterladen, ausführbar machen (`chmod +x`) und starten, oder das `.deb` installieren. SteamCMD benötigt 32-Bit-Bibliotheken (Debian/Ubuntu: `lib32gcc-s1`).

## Updates

RimUI sucht beim Start und unter Einstellungen → Über nach neuen Versionen. Die Installation lädt das Update, prüft den SHA-256-Wert und startet die App neu (Windows und AppImage; `.deb` öffnet die Download-Seite). Version 1.0.9 und älter muss einmal von Hand ersetzt werden.

## Screenshots

![Hauptbildschirm — Kommandozentrale, beide Regale, Mod-Details](docs/screenshots/main-en.png)

| Einstellungen | Steam-Workshop |
|---|---|
| ![Einstellungen — Sprache, Pfade, Download-Methode](docs/screenshots/settings-en.png) | ![Steam-Workshop — Browser, Detailansicht, Download-Warteschlange](docs/screenshots/steamcmd-en.png) |

## Funktionen

- **Zwei Regale** — Bibliothek (passiv) ↔ aktive Ladereihenfolge; Drag & Drop mit orangefarbener Einfügemarkierung.
- **Suche und Filter** — Volltextsuche, Quellenfilter (Alle / Workshop / Lokal / Extern / DLC / Defekt), RimWorld-Versionsfilter sowie Sortierung nach Ladereihenfolge, Name, Autor, letzter Änderung oder Abhängigkeitsanzahl.
- **Profile (Presets)** — erstellen, speichern, anwenden, duplizieren, umbenennen, löschen; die Arbeitskopie bleibt von Default getrennt; Import/Export als `.rimui` (groups + mod files), `.rml`, `ModsConfig.xml`, `.txt`.
- **Sortierung nach Regeln** — Mod-Regeln (`About.xml`), RimSort-Community-Regeln und Abhängigkeiten in einem Graphen; eine korrekte Liste bleibt unverändert.
- **Speichern und Starten** — Default ist die Liste des Spiels und ändert sich nur beim Speichern; Presets speichern sich selbst. Presets lassen sich frei anordnen; die Ladereihenfolge des Spiels wird getrennt berechnet. Starten speichert und öffnet das Spiel.
- **Fehlerberichte** — liest RimWorld-Protokolle, nennt verantwortliche Mods und erklärt das Problem.
- **Fünf Designs** — Blau, Graphit, Wald, Papier und Eis.
- **Sortierung prüfen** — Erfolgs-Toast; Dialog für fehlende Abhängigkeiten aktiviert vorhandene Mods und lädt den Rest aus dem Workshop (inkl. DLC-Kennzeichnung); Zyklusfehler; Reihenfolgeverstöße mit SORT-Empfehlung.
- **Rückgängig / Wiederholen** — persistenter Verlauf, standardmäßig 30 Schritte.
- **Steam-Workshop** — Suche (Trend bei leerer Suche), Filter, gecachte Details, Galerie-Lightbox mit Mausrad-Zoom und Ziehen, Stapelwarteschlange, 1–100 gleichzeitige Downloads (Standard 3), Updates-Tab.
- **Bibliothek** — alle Mods auf der Festplatte in einem Fenster: Ordner oder ZIPs ablegen, ausgewählte Mods oder ein ganzes Preset als ZIP packen, gruppieren, favorisieren, in den Papierkorb löschen und Workshop-Updates sehen.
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
6. Bibliothek → Workshop → Entdecken → zur Warteschlange → herunterladen.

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
