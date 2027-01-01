<p align="center">
  <img src="public/rimui-mark.svg" width="96" alt="RimUI-Logo" />
</p>

# RimUI

> Ein schneller, dunkler, industrieller Desktop-Modmanager für RimWorld — **Tauri 2 + TypeScript + Rust**.

RimUI verwaltet große Mod-Listen auf zwei Regalen, hält die Ladereihenfolge abhängigkeitsbewusst und verbindet Profile, Mod-Bibliothek, Fehlerberichte, Steam-Workshop-Browser und sechs Sprachen in einem nativen Desktop-Fenster. Für 1.300+ Mods gebaut: Scannen, Sortieren und Rendern bleiben responsiv.

**Sprache:** [English](README.md) · [Türkçe](README.tr.md) · [Deutsch](README.de.md) · [Français](README.fr.md) · [Español](README.es.md) · [Русский](README.ru.md)

## Download

Die neueste Version findest du unter **[Releases](https://github.com/Pulsariums/RimUi/releases/latest)**.

- **Windows x64:** portables ZIP entpacken und `RimUI.exe` starten oder das Setup verwenden. Das portable ZIP braucht keinen Installer.
- **Linux x64:** `.AppImage` herunterladen, ausführbar machen (`chmod +x`) und starten, oder `.deb` installieren. SteamCMD braucht 32-Bit-Bibliotheken (`lib32gcc-s1` unter Debian/Ubuntu).
- **Voraussetzung:** Microsoft Edge WebView2 Runtime (meist auf Windows 10/11 vorhanden) und Internetzugriff für Workshop-Funktionen.
- Release-Hinweise und SHA-256 stehen auf der Release-Seite.
- Builds sind unsigniert; Windows SmartScreen kann beim ersten Start warnen.
- RimUI läuft als Einzelinstanz: Ein zweiter Start holt das bestehende Fenster zurück und fokussiert es. Einstellungen und SteamCMD sind eigene Fenster und werden beim erneuten Öffnen fokussiert statt dupliziert.

## Updates

RimUI prüft beim Start und unter **Einstellungen → Über** auf eine neue Version. **Installieren und neu starten** lädt sie herunter, prüft die SHA-256 und startet die App neu (Windows und AppImage; `.deb` öffnet die Downloadseite). Versionen 1.0.9 und älter müssen einmal von Hand ersetzt werden.

## Screenshots

![Hauptfenster — Kommandozentrale, beide Regale, Mod-Detail](docs/screenshots/main-en-v2.png)

| Einstellungen | Steam Workshop |
|---|---|
| ![Einstellungen — Sprache, Theme, Schrift](docs/screenshots/settings-en-v2.png) | ![Steam Workshop — Browser, Detailansicht, Download-Warteschlange](docs/screenshots/steamcmd-en-v2.png) |

## Funktionen

### Mod-Arbeitsbereich

- **Zwei Regale** — Bibliothek (passiv) und aktive Ladereihenfolge nebeneinander; Drag & Drop zwischen den Regalen oder innerhalb des aktiven Regals mit orangefarbener Einfügemarkierung.
- **Suche, Filter und Sortierung** — Volltextsuche, Quellfilter (Alle / Workshop / Lokal / Extern / DLC / Tot / Szenarien), RimWorld-Versionsfilter und Sortierung nach Ladereihenfolge, Name, Autor, zuletzt geändert, Abhängigkeitsanzahl oder Fehlerstatus.
- **DLC-Behandlung** — offizielle Erweiterungen erhalten auf beiden Regalen eine eigene obere Gruppe, visuelle Unterscheidung, echten Namen und `DLC`-Badge. Auf-/Zuklappzustand wird pro Regal getrennt gehalten.
- **Eigene Gruppen** — Gruppen erstellen, umbenennen und löschen; Mods über das Kartenmenü hinzufügen oder entfernen. Gruppen werden mit dem Profil gespeichert.
- **Mod-Details** — rechter Inspektor mit Vorschau, Metadaten, Abhängigkeiten, umgekehrten Abhängigkeiten, Beschreibung und Fehlern der letzten Sitzung.
- **Anzahl umgekehrter Abhängigkeiten** — eine Karte zeigt, wie viele aktive Mods von ihr abhängen; der Inspektor listet sie. Gezählt wird nur in der aktiven Liste.
- **Geister gelöschter Mods** — verschwindet eine aktive Mod von der Festplatte, bleibt ihre Karte als `SILINMIS`/tot im aktiven Regal. Paket-ID, Anzeigename und Workshop-ID werden gemerkt, damit die Mod über die Karte neu geladen werden kann.
- **Live-Aktualisierung** — der Mods-Ordner wird beim Fokuswechsel, alle 60 Sekunden sichtbar und über die Aktualisieren-Schaltfläche neu gescannt.
- **Szenario-Unterstützung** — Szenario-Dateien werden erkannt, separat gruppiert und vor der Nutzung auf fehlende Inhalte geprüft; Export als `.rsc` neben einer Mod-Liste ist möglich.

### Ladereihenfolge, Speichern und Starten

- **Abhängigkeits- und Regel-Engine** — parst RimWorld-`About.xml`-Formate (`<dependencies>`, `<modDependencies>`, `<modDependenciesByVersion>`), `loadBefore` / `loadAfter` und RimSort-Community-Regeln in einem Graphen. Eine korrekte Liste bleibt unverändert; widersprüchliche Regeln werden übersprungen.
- **Deterministische Sortierung** — RimSort-artige Stufung + topologische (Kahn-)Sortierung mit stabilem Tie-Break nach aktiver Reihenfolge und Zykluserkennung.
- **Sortierung prüfen** — prüft fehlende Abhängigkeiten, Zyklen und Reihenfolgeverstöße. Installierte, inaktive Abhängigkeiten werden angeboten/aktiviert; fehlende können per Steam-ID aus dem Workshop geladen werden (inkl. DLC-Badge).
- **Speichern und Starten** — **Default** ist die Liste des Spiels und ändert sich nur beim Speichern; **Presets** speichern jede Änderung selbst, und ihre sichtbare Reihenfolge ist von der berechneten Spielreihenfolge getrennt. **Starten** speichert den Arbeitsstand nach `ModsConfig.xml` und Default und startet RimWorld. Läuft das Spiel, wird die Start-Schaltfläche zu **Spiel schließen** und beendet es nach Bestätigung.
- **Startprüfung** — fehlende Abhängigkeiten werden geprüft; die Spielversion wird mit Mod-Zielen verglichen, und für neuere Spiele gebaute Mods werden markiert. Starten sortiert nicht; Sortieren ist eine separate SORT-Aktion.
- **ModsConfig-Watcher** — externe Änderungen an `ModsConfig.xml` werden entprellt in die UI übernommen. Setzt RimWorld die Datei nach einem Mod-Ladefehler auf Core-only zurück, behält RimUI die aktive Liste und zeigt eine Warnung.
- **Sicheres Schließen** — bei ungespeichertem Default-Arbeitsstand fragt das Schließen nach **Speichern und beenden / Ohne Speichern beenden / Abbrechen**; Speicher- und Schließfehler werden angezeigt.

### Profile, Verlauf und Bibliothek

- **Profile (Presets)** — erstellen, speichern, anwenden, duplizieren, umbenennen und löschen; die Arbeitskopie bleibt von Default getrennt.
- **Import / Export** — `.rimui` (Gruppen + Mod-Dateien), lesbare `.rml`-Listen, `ModsConfig.xml` und `.txt`; doppelte IDs und unbekannte Einträge werden beim Import aufgelöst.
- **Undo / Redo** — profilbezogener persistenter Verlauf, standardmäßig 30 Schritte; Toolbar oder `Ctrl+Z`, `Ctrl+Y`, `Ctrl+Shift+Z`.
- **Bibliothek-Tab** — alle Mods auf der Festplatte in einer Ansicht: Ordner oder ZIPs hinzufügen, ausgewählte Mods oder ein ganzes Preset als ZIP packen, gruppieren/favorisieren, in den Papierkorb löschen, Duplikate / kaputte / veraltete / aus dem Workshop entfernte Mods filtern und Workshop-Updates sehen.
- **Szenarien und Mod-Pakete** — Szenario-Tab, Warnungen bei fehlenden Inhalten und Packen ausgewählter Mods/Presets.

### Fehlerberichte und Log-Doctor

- **Log-Berichte** — liest aktuelle, vorherige und Absturz-Logs von RimWorld (`Player.log`, `Player-prev.log`, Crash-Ordner), archiviert ältere Sitzungen als ZIP und listet sie unter **Einstellungen → Berichte**.
- **Verantwortliche Mods** — Fehler werden den verursachenden Mods zugeordnet, nach Schwere gruppiert und mit einer klaren Korrektur pro Fehlerkarte erklärt; zusammenhängende Fehler und verdächtige Mods werden markiert.
- **Aktionen** — Fehler kopieren, vorausgefüllten GitHub-Bericht öffnen, zur Mod-Karte springen, Verdächtige deaktivieren/löschen oder Ersatz für aufgegebene Mods suchen.
- **Speicher- und Versionserklärungen** — Out-of-Memory-Abstürze und RimWorld-1.7-Fehler werden verständlich erklärt; Mods für neuere Spiele werden vor dem Start gewarnt.

### Steam Workshop und Downloads

- **Workshop-Browser** — Suche, Bereichs- und Sortierfilter, Seitennavigation; leere Suche lädt die Standard-Übersicht. Details werden 10 Minuten im Fenster gecacht.
- **Mod-Detailpanel** — Autor, Bewertung, Abonnenten, Dateigröße, letztes Update, Beschreibung, Screenshot-Galerie mit Zoom/Ziehen, Übersetzen-Schaltfläche und **Im Workshop öffnen**.
- **Warteschlange mit ausdrücklicher Starterlaubnis** —
  - `ZUR WARTESCHLANGE HINZUFÜGEN` (`KUYRUĞA EKLE`) legt eine Mod im Zustand **Wartet auf Start** (`İZİN BEKLİYOR`) an; sie wird noch nicht geladen.
  - `JETZT HERUNTERLADEN` (`HEMEN İNDİR`) fügt hinzu und startet sofort.
  - Im Warteschlange-Tab hat jede wartende Zeile eine eigene **START**-Schaltfläche; `WARTENDE STARTEN` startet alle wartenden Zeilen. Während eines Downloads hinzugefügte Zeilen reihen sich ein.
  - Standardmäßige Parallelität ist **1** (sequenziell). Die Einstellung 1–100 bleibt in den Einstellungen verfügbar.
- **Verstecktes SteamCMD und Fortschritt** — SteamCMD läuft mit versteckter Konsole; die Ausgabe wird gelesen und die Staging-Größe überwacht, um Prozent und Geschwindigkeit zu melden. Fortschritt erscheint pro Zeile und in der unteren globalen Leiste. In der Verbindungsphase steht `VERBINDE`; Prozent beginnt beim Staging. Laufende Downloads können abgebrochen werden.
- **Updates-Tab** — vergleicht installierte Mods mit Workshop-Metadaten auf aktuelle/Ziel-RimWorld-Versionen und Warnungen für neuere Spiele; Updates gehen direkt in die Live-Warteschlange.
- **Installiert/Bibliothek-Tab** — listet installierte Mods, löst Workshop-IDs auf, zeigt Downloadstatus und Badges für veraltet, doppelt, kaputt oder entfernt.
- **Download-Methoden** — SteamCMD (eingebetteter Bootstrap, anonym; beim ersten Gebrauch verwalteter Ordner) oder Steam-Client (Steam muss laufen und der Account muss RimWorld besitzen). Fehlende Lizenz zeigt einen klaren Fehler.
- **Bild- und Detailkorrekturen** — Workshop-Bilder werden von Steam-CDN-Hosts geladen (`steamusercontent.com`, `steamstatic.com`, `akamaihd.net`, `steamcommunity.com`); fehlgeschlagene Bilder werden `NO IMG`; Größen nutzen KB/MB/GB, fehlende Bewertungsdaten zeigen `—`.

### Einstellungen und Oberfläche

- **Sechs Sprachen** — English, Türkçe, Deutsch, Français, Español, Русский; Sprachwechsel aktualisiert alle offenen Fenster sofort.
- **Fünf Themes** — Blau, Graphit, Wald, Papier und Eis.
- **Sechs Schriften** — Inter, Segoe UI, Consolas, Candara, Permanent Marker und Comic Sans MS.
- **Pfade** — Steam-Registry + `libraryfolders.vdf`, Epic-Manifeste, GOG-Registry, Heroic, übliche Linux-Pfade und begrenzter Programmscan; manuelle Auswahl immer möglich.
- **Weitere Einstellungen** — Download-Methode, parallele Downloads, Verlaufslimit, Cache leeren, Update-Prüfung und Über-Panel.
- **Getrennte Fenster** — Einstellungen und SteamCMD öffnen in eigenen Tauri-Fenstern.

### Sicherheit und Leistung

- **Pfadschutz** — Mod-Pfade werden vor Start/Schreiben/Löschen validiert; nur der konfigurierte Mods-Ordner, `ModsConfig.xml` und RimUIs eigene Datenordner werden berührt.
- **Keine Schreibzugriffe auf den Spielkern** — RimUI ändert `Data/Core` nicht, patcht Spiel-Assemblies nicht zur Laufzeit und schreibt Texturen nicht um.
- **Schnelles Scannen** — Single-Flight-Scan in Rust, 10-Sekunden-Scan-Cache, SQLite-Metadaten-Cache, diffbasiertes UI-Rendering, gedrosselte Warteschlangen-Updates und entprellter `ModsConfig.xml`-Watcher.
- **Keine Telemetrie** — RimUI sendet keine Analysedaten; Netzwerkzugriff dient Workshop-Seiten, SteamCMD, Update-Prüfung und optionaler Übersetzung.

## Verwendung

1. **Erster Start** — RimWorld-Pfade automatisch erkennen lassen oder in den Einstellungen wählen.
2. **Ladereihenfolge aufbauen** — Mods aus dem Bibliotheksregal ins aktive Regal ziehen oder über das Kartenmenü aktivieren. DLCs bleiben in ihrer oberen Gruppe.
3. **Sortieren und prüfen** — SORT sortiert nach Abhängigkeiten und Regeln; PRÜFEN kontrolliert fehlende Abhängigkeiten, Zyklen und Reihenfolgeverstöße.
4. **Speichern oder starten** — unter Default schreibt SPEICHERN die aktive Liste nach `ModsConfig.xml`; START führt die Vorprüfung aus, schreibt den Arbeitsstand und startet RimWorld. Presets speichern ihre Änderungen automatisch.
5. **Profile und Gruppen** — Profil erstellen, speichern, Gruppen anlegen und bei Bedarf als `.rimui`, `.rml`, `ModsConfig.xml` oder `.txt` exportieren.
6. **Gelöschte Mods reparieren** — gelöschte aktive Mods bleiben als Geisterkarte; Download-Schaltfläche oder Dialog für fehlende Abhängigkeiten nutzen.
7. **Steam Workshop** — `[STEAMCMD]` öffnen, suchen oder stöbern, dann `ZUR WARTESCHLANGE HINZUFÜGEN` (wartet auf START) oder `JETZT HERUNTERLADEN` (startet sofort). Fortschritt im Warteschlange-Tab verfolgen.
8. **Fehlerberichte** — nach einem fehlgeschlagenen Start **Einstellungen → Berichte** öffnen, Sitzungslog wählen und verantwortliche Mod / Korrektur lesen.

## SteamCMD- und Workshop-Hinweise

- Der SteamCMD-Bootstrap ist in der Binärdatei eingebettet und wird beim ersten Gebrauch nach `%LOCALAPPDATA%\RimWorldForge\steamcmd` entpackt. Beim ersten Start aktualisiert sich SteamCMD selbst (ca. 150 MB).
- Eine eigene `steamcmd.exe` kann in den Einstellungen gewählt werden; RimUI sucht vor der verwalteten Installation nach einer vorhandenen Installation.
- Downloads laufen als `+login anonymous +workshop_download_item 294100 <id> +quit` in einem eindeutigen temporären Arbeitsordner; danach wird der Inhalt in den konfigurierten Mods-Ordner verschoben. Ein Abbruch beendet den SteamCMD-Prozessbaum.
- SteamCMD gibt für Workshop-Downloads keinen nutzbaren Prozentwert aus; RimUI schätzt den Fortschritt aus dem Staging-Ordner und der `stage`-Summe in `content_log.txt`. Der Prozentwert ist ungefähr; bei Parallelität über 1 ist er ein Mittelwert über aktive Einträge.
- Suche und Details brauchen keinen API-Key: Community-Seiten werden gescrapt und der eingebettete JSON-Index gelesen. Für Suche, Galeriebilder und Downloads ist Netzwerkzugriff auf Steam nötig.
- SteamCMD-Konsolenfenster werden per `CREATE_NO_WINDOW` versteckt; auch die Hilfsaufrufe `reg` und `tasklist` sind versteckt.

## Daten und Dateien

| Element | Ort |
|---|---|
| RimWorld-Mods | Konfigurierter Mods-Ordner (automatisch erkannt oder in den Einstellungen gewählt) |
| Spielkonfiguration | `%USERPROFILE%\AppData\LocalLow\Ludeon Studios\RimWorld by Ludeon Studios\Config\ModsConfig.xml` |
| Profile | `%LOCALAPPDATA%\RimWorldModHelper\profiles.json` (localStorage dient als Cache) |
| Metadaten-Cache | `%LOCALAPPDATA%\RimWorldModHelper\mods_cache.db` |
| Verwaltetes SteamCMD | `%LOCALAPPDATA%\RimWorldForge\steamcmd` |
| Archivierte Logs | `%LOCALAPPDATA%\RimWorldForge\logs` |
| Einstellungen und UI-Zustand | WebView localStorage (`app_settings`, Sprache, Schrift, Theme, UI-Einstellungen) |

RimUI schreibt nur beim Speichern, Anwenden, Herunterladen oder Starten in die RimWorld-Konfiguration und den Mods-Ordner. Profile und Cache-Dateien bleiben in RimUIs eigenen lokalen Datenordnern.

## Entwicklung

Voraussetzungen: Node.js 18+, Rust stable (durch `rust-toolchain.toml` fixiert), Tauri-v2-Voraussetzungen (Windows: MSVC-Buildtools + WebView2; Linux: WebKitGTK, librsvg, patchelf, xdg-utils) und Internetzugriff für Workshop-Funktionen.

```bash
npm install
npm run tauri dev       # in der Entwicklung ausführen
npm run build           # TypeScript-Prüfung + Vite-Produktionsbuild
npm run tauri build     # nativer Build
```

Release-Builds erzeugt GitHub Actions (**Actions → Release → Run workflow**). Der Workflow baut Windows- und Linux-Pakete, erstellt das Release und lädt das portable Windows-ZIP (`RimUI-<Version>-windows-x64-portable.zip`) sowie Linux-`.AppImage` und `.deb` hoch.

### Projektstruktur

```
src/                         TypeScript-Frontend
  main.ts                    App-Controller, Schließablauf, Profile, Start
  components/mod-list/       Regale, Karten, Drag & Drop, Detailpanel
  components/shared/         Toast, ErrorModal, ConfirmModal und gemeinsame UI
  store/                     modStore, profileStore, settingsStore
  services/                  modService, modListIO, i18nService, windowManager,
                             tauriBridge, modRefStore, libraryService, updater,
                             scenarioService, replacements, gameErrors
  ui/                        Erscheinungsbild, Themes, Auswahl, Export-/Update-Dialoge
  windows/steamcmd/          Workshop-Browser, Bibliothek, Warteschlange, Fortschritt
  windows/settings/          Einstellungsbereiche und Fehlerberichte
  i18n/                      tr, en, de, fr, es, ru Wörterbücher
  styles/                    Design-Tokens und Komponenten-Styles
src-tauri/src/               Rust-Backend
  lib.rs                     Tauri-Kommandos, Plugins, Single-Instance-Callback
  mod_engine/                xml_parser, sorter, community_rules, replacements, safe_path
  data_store/                cache (SQLite)
  path_detect.rs             Pfaderkennung (Steam/Epic/GOG/Heroic/Linux)
  child_env.rs               Helfer für versteckte Konsolenprozesse und Prozessbaum-Kill
  steamcmd.rs                SteamCMD-Bootstrap, Downloads, Fortschrittsmonitor
  steamworks_dl.rs           Download über Steam-Client
  workshop.rs                Workshop-Suche/-Details/-Versionen/-Übersetzung
  game.rs, library.rs        Spielstart/-status und Bibliotheksoperationen
  log_doctor/                RimWorld-Log-Parsing, Berichte und Archiv
  scenarios.rs               Szenario-Erkennung und -Prüfung
  self_update.rs             In-App-Update-Prüfung und Installer
  resources/steamcmd.zip     eingebetteter SteamCMD-Bootstrap
src-tauri/capabilities/      Tauri-ACL-Berechtigungen (Fenster schließen/destroy usw.)
```

## Fehlerbehebung

- **SmartScreen-Warnung** — Builds sind unsigniert; „Weitere Informationen → Trotzdem ausführen“ nur bei Dateien von der offiziellen Releases-Seite wählen.
- **Kein SteamCMD-Fenster** — erwartet. SteamCMD läuft versteckt; Warteschlange-Tab und untere Fortschrittsleiste beobachten. Der erste Start kann länger dauern, während SteamCMD sich aktualisiert.
- **Fortschritt bleibt einige Sekunden bei 0** — SteamCMD verbindet sich mit Steam. Die Zeile zeigt `VERBINDE`; Prozent beginnt nach dem Staging.
- **Abhängigkeit fehlt** — PRÜFEN oder START ausführen; installierte Mods werden automatisch aktiviert/angeboten, fehlende können per Workshop-ID geladen werden. Hat ein Geist keine Workshop-ID, meldet die Download-Schaltfläche, dass die ID nicht aufgelöst werden konnte.
- **RimWorld hat die Mod-Liste auf Core-only zurückgesetzt** — passiert meist nach einem Ladefehler einer Mod. RimUI behält die Liste in der UI und warnt; unter **Einstellungen → Berichte** die verantwortliche Mod finden, deaktivieren und erneut speichern/starten.
- **Spiel startet nicht oder stürzt beim Laden ab** — im neuesten Bericht nachsehen; Mods für neuere RimWorld-Versionen werden vor dem Start markiert, Out-of-Memory-Abstürze erklärt.
- **Keine zwei Fenster** — Einstellungen und SteamCMD sind Einzelfenster; erneutes Öffnen fokussiert das bestehende Fenster. Ein zweiter Start von `RimUI.exe` holt das Hauptfenster zurück und fokussiert es statt eine neue Instanz zu öffnen.
- **Workshop-Bilder laden nicht** — Internetzugriff auf Steams Bild-CDN prüfen. Fehlgeschlagene Bilder werden durch `NO IMG` ersetzt.
- **Steam-Client-Download schlägt fehl** — Steam muss laufen und der Account muss RimWorld besitzen. Ohne Steam-Client SteamCMD verwenden.
- **Linux: SteamCMD startet nicht** — 32-Bit-Bibliotheken installieren (`lib32gcc-s1`) und sicherstellen, dass die AppImage ausführbar ist.
- **In-App-Update unter `.deb`** — `.deb`-Installationen öffnen die Release-Seite; die neue `.deb` dort herunterladen.

## Lizenz

MIT
