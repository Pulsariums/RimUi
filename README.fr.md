# RimUI

> Un gestionnaire de mods de bureau rapide, sombre et industriel pour RimWorld — **Tauri 2 + TypeScript + Rust**.

RimUI gère plus de 1 300 mods sur deux étagères, maintient l'ordre de chargement conscient des dépendances et réunit profils, navigateur du Workshop Steam et six langues dans une seule fenêtre native. Conçu pour les grandes listes : l'analyse, le tri et le rendu restent fluides.

**Langue :** [English](README.md) · [Türkçe](README.tr.md) · [Deutsch](README.de.md) · [Français](README.fr.md) · [Español](README.es.md) · [Русский](README.ru.md)

## Téléchargement

Téléchargez le ZIP portable Windows x64 depuis la [dernière version](https://github.com/Pulsariums/RimUi/releases/latest), extrayez-le et lancez `RimUI.exe`. Aucun installateur. Nécessite Microsoft Edge WebView2 Runtime (généralement préinstallé sur Windows 10/11).

Linux x64 : téléchargez l’`.AppImage`, rendez-la exécutable (`chmod +x`) et lancez-la, ou installez le `.deb`. SteamCMD requiert des bibliothèques 32 bits (Debian/Ubuntu : `lib32gcc-s1`).

## Mises à jour

RimUI recherche les nouvelles versions au démarrage et dans Paramètres → À propos. L’installation télécharge la mise à jour, vérifie son SHA-256 et redémarre l’application (Windows et AppImage ; le `.deb` ouvre la page de téléchargement). Les versions 1.0.9 et antérieures doivent être remplacées une fois à la main.

## Captures d'écran

![Écran principal — centre de commande, deux étagères, détail du mod](docs/screenshots/main-en.png)

| Paramètres | Workshop Steam |
|---|---|
| ![Paramètres — langue, chemins, méthode de téléchargement](docs/screenshots/settings-en.png) | ![Workshop Steam — navigateur, détail, file de téléchargement](docs/screenshots/steamcmd-en.png) |

## Fonctionnalités

- **Deux étagères** — Bibliothèque (passive) ↔ ordre de chargement actif ; glisser-déposer avec repère d'insertion orange.
- **Recherche et filtres** — recherche plein texte, filtre de source (Tout / Workshop / Local / Externe / DLC / Mort), filtre de version RimWorld et tri par ordre de chargement, nom, auteur, dernière modification ou nombre de dépendances.
- **Profils (presets)** — créer, enregistrer, appliquer, dupliquer, renommer, supprimer ; copie de travail séparée de Default ; import/export `.rimui` (groups + mod files), `.rml`, `ModsConfig.xml`, `.txt`.
- **Tri par règles** — règles des mods (`About.xml`), règles communautaires de RimSort et dépendances dans un seul graphe ; une liste correcte reste inchangée.
- **Enregistrer et Lancer** — Default est la liste du jeu et ne change qu'à l'enregistrement ; les presets s'enregistrent seuls. Un preset se dispose librement ; l'ordre de chargement du jeu est calculé à part. Lancer enregistre et ouvre le jeu.
- **Rapports d'erreurs** — lit les journaux de RimWorld, nomme les mods responsables et explique le problème.
- **Cinq thèmes** — bleu, graphite, forêt, papier et glace.
- **Valider le tri** — toast de succès ; fenêtre des dépendances manquantes qui active les mods présents et télécharge les autres depuis le Workshop (badge DLC inclus) ; erreurs de cycle ; violations d'ordre avec suggestion SORT.
- **Annuler / Rétablir** — historique persistant, 30 étapes par défaut.
- **Workshop Steam** — recherche (tendances si la recherche est vide), filtres, détails en cache, lightbox de galerie avec zoom molette et glisser, file groupée, 1–100 téléchargements simultanés (3 par défaut), onglet mises à jour.
- **Bibliothèque** — tous les mods du disque dans une fenêtre : ajout par dépôt de dossiers ou ZIP, empaquetage de mods ou d'un preset entier en ZIP, groupes, favoris, suppression vers la corbeille et mises à jour Workshop.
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
6. Bibliothèque → Workshop → Explorer → ajouter à la file → télécharger.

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
