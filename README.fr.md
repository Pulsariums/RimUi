<p align="center">
  <img src="public/rimui-mark.svg" width="96" alt="Logo RimUI" />
</p>

# RimUI

> Un gestionnaire de mods de bureau rapide, sombre et industriel pour RimWorld — **Tauri 2 + TypeScript + Rust**.

RimUI gère de grandes listes de mods sur deux étagères, maintient un ordre de chargement conscient des dépendances et réunit profils, bibliothèque de mods, rapports d'erreurs, navigateur Steam Workshop et six langues dans une seule fenêtre native. Conçu pour 1 300+ mods : l'analyse, le tri et le rendu restent réactifs.

**Langue :** [English](README.md) · [Türkçe](README.tr.md) · [Deutsch](README.de.md) · [Français](README.fr.md) · [Español](README.es.md) · [Русский](README.ru.md)

## Téléchargement

Récupère la dernière version sur **[Releases](https://github.com/Pulsariums/RimUi/releases/latest)**.

- **Windows x64 :** décompresse le ZIP portable et lance `RimUI.exe`, ou utilise le programme d'installation. Le ZIP portable ne demande aucun installateur.
- **Linux x64 :** télécharge le `.AppImage`, rends-le exécutable (`chmod +x`) et lance-le, ou installe le `.deb`. SteamCMD a besoin des bibliothèques 32 bits (`lib32gcc-s1` sur Debian/Ubuntu).
- **Prérequis :** Microsoft Edge WebView2 Runtime (généralement déjà installé sur Windows 10/11) et accès Internet pour les fonctions Workshop.
- Les notes de version et le SHA-256 sont publiés sur la page de release.
- Les builds ne sont pas signés ; SmartScreen peut avertir au premier lancement.
- RimUI est en instance unique : un second lancement restaure et met au premier plan la fenêtre existante. Les Paramètres et SteamCMD sont des fenêtres séparées et se réouvrent au premier plan au lieu d'être dupliquées.

## Mises à jour

RimUI vérifie une nouvelle version au démarrage et dans **Paramètres → À propos**. **Installer et redémarrer** la télécharge, vérifie son SHA-256 et redémarre l'application (Windows et AppImage ; `.deb` ouvre la page de téléchargement). Les versions 1.0.9 et antérieures doivent être remplacées une fois à la main.

## Captures d'écran

![Écran principal — centre de commande, deux étagères, détail du mod](docs/screenshots/main-en.png)

| Paramètres | Steam Workshop |
|---|---|
| ![Paramètres — langue, chemins, méthode de téléchargement](docs/screenshots/settings-en.png) | ![Steam Workshop — navigateur, détail, file de téléchargement](docs/screenshots/steamcmd-en.png) |

## Fonctionnalités

### Espace de travail des mods

- **Deux étagères** — Bibliothèque (passifs) et ordre de chargement actif côte à côte ; glisser-déposer entre les étagères ou dans l'étagère active avec un repère d'insertion orange.
- **Recherche, filtres et tri** — recherche plein texte, filtre de source (Tous / Workshop / Local / Externe / DLC / Morts / Scénarios), filtre de version RimWorld et tri par ordre de chargement, nom, auteur, dernière modification, nombre de dépendances ou état d'erreur.
- **Gestion des DLC** — les extensions officielles ont leur propre groupe supérieur sur les deux étagères, un visuel distinct, leur vrai nom et un badge `DLC`. L'état plié/déplié est conservé par étagère.
- **Groupes personnalisés** — créer, renommer et supprimer des groupes ; ajouter ou retirer des mods depuis le menu de la carte. Les groupes sont enregistrés avec le profil.
- **Détail du mod** — inspecteur à droite avec aperçu, métadonnées, dépendances, dépendants inverses, description et erreurs de la dernière session.
- **Nombre de dépendances inverses** — une carte indique combien de mods actifs dépendent d'elle ; l'inspecteur les liste. Le comptage se fait uniquement dans la liste active.
- **Fantômes de mods supprimés** — si un mod actif disparaît du disque, sa carte reste dans l'étagère active en `SILINMIS`/mort. L'ID de paquet, le nom affiché et l'ID Workshop sont mémorisés pour permettre le retéléchargement depuis la carte.
- **Rafraîchissement en direct** — le dossier Mods est rescanné au retour du focus, toutes les 60 secondes quand la fenêtre est visible, et via le bouton d'actualisation de l'étagère.
- **Prise en charge des scénarios** — les fichiers de scénario sont reconnus, regroupés séparément et vérifiés pour les contenus manquants ; export possible en `.rsc` à côté d'une liste de mods.

### Ordre de chargement, enregistrement et lancement

- **Moteur de dépendances et de règles** — analyse les formats `About.xml` de RimWorld (`<dependencies>`, `<modDependencies>`, `<modDependenciesByVersion>`), `loadBefore` / `loadAfter` et les règles communautaires RimSort dans un même graphe. Une liste correcte reste inchangée ; les règles contradictoires sont ignorées.
- **Tri déterministe** — étagement façon RimSort + tri topologique (Kahn) avec départage stable par ordre actif et détection de cycles.
- **Valider le tri** — vérifie dépendances manquantes, cycles et violations d'ordre. Les dépendances installées mais inactives sont proposées/activées ; les manquantes peuvent être téléchargées depuis le Workshop par Steam ID (badge DLC inclus).
- **Enregistrer et lancer** — **Default** est la liste du jeu et ne change qu'à l'enregistrement ; les **presets** enregistrent chaque modification automatiquement, et leur ordre visible est séparé de l'ordre de jeu calculé. **Lancer** enregistre l'espace de travail dans `ModsConfig.xml` et Default, puis démarre RimWorld. Quand le jeu tourne, le bouton devient **Fermer le jeu** et peut l'arrêter après confirmation.
- **Contrôle avant lancement** — les dépendances manquantes sont vérifiées ; la version du jeu est comparée aux cibles des mods et les mods conçus pour un jeu plus récent sont signalés. Lancer ne trie pas ; le tri est toujours une action TRIER séparée.
- **Surveillance de ModsConfig** — les modifications externes de `ModsConfig.xml` sont temporisées et reflétées dans l'interface. Si RimWorld réinitialise le fichier sur Core-only après une erreur de chargement, RimUI conserve la liste active et affiche un avertissement.
- **Fermeture sûre** — avec un espace Default non enregistré, la fermeture demande **Enregistrer et quitter / Quitter sans enregistrer / Annuler** ; les échecs d'enregistrement ou de fermeture sont signalés.

### Profils, historique et bibliothèque

- **Profils (presets)** — créer, enregistrer, appliquer, dupliquer, renommer et supprimer ; la copie de travail reste séparée de Default.
- **Import / export** — `.rimui` (groupes + fichiers de mods), listes `.rml` lisibles, `ModsConfig.xml` et `.txt` ; les IDs en double et entrées inconnues sont résolus à l'import.
- **Annuler / Rétablir** — historique persistant par profil, 30 étapes par défaut ; barre d'outils ou `Ctrl+Z`, `Ctrl+Y`, `Ctrl+Shift+Z`.
- **Onglet Bibliothèque** — tous les mods sur le disque dans une vue : ajouter des dossiers ou ZIP, emballer les mods sélectionnés ou un preset en ZIP, grouper/favoriser, supprimer vers la corbeille, filtrer doublons / cassés / obsolètes / retirés du Workshop et voir les mises à jour Workshop.
- **Scénarios et packs de mods** — onglet scénarios, avertissements de contenu manquant et emballage des mods/presets sélectionnés.

### Rapports d'erreurs et log doctor

- **Rapports de logs** — lit les logs actuels, précédents et de crash de RimWorld (`Player.log`, `Player-prev.log`, dossiers de crash), archive les anciennes sessions en ZIP et les liste sous **Paramètres → Rapports**.
- **Mods responsables** — les erreurs sont attribuées aux mods qui les causent, regroupées par gravité et expliquées avec une correction claire par carte ; erreurs liées et mods suspects sont marqués.
- **Actions** — copier l'erreur, ouvrir un rapport GitHub prérempli, aller à la carte du mod, désactiver/supprimer les suspects ou chercher un remplaçant pour un mod abandonné.
- **Explications mémoire et versions** — les crashs par manque de mémoire et les erreurs RimWorld 1.7 sont expliqués simplement ; les mods pour un jeu plus récent sont signalés avant lancement.

### Steam Workshop et téléchargements

- **Navigateur Workshop** — recherche, filtres de section et de tri, résultats paginés ; une recherche vide charge la liste par défaut. Les détails sont mis en cache 10 minutes dans la fenêtre.
- **Panneau de détail** — auteur, note, abonnés, taille du fichier, dernière mise à jour, description, galerie avec zoom/glisser, bouton de traduction et **Ouvrir dans le Workshop**.
- **File avec autorisation de démarrage explicite** —
  - `AJOUTER À LA FILE` (`KUYRUĞA EKLE`) ajoute le mod à l'état **En attente de démarrage** (`İZİN BEKLİYOR`) ; il ne télécharge pas encore.
  - `INSTALLER` (`HEMEN İNDİR`) ajoute le mod et le démarre immédiatement.
  - Dans l'onglet File, chaque ligne en attente a son bouton **DÉMARRER** ; `DÉMARRER LES EN ATTENTE` démarre toutes les lignes en attente. Les lignes ajoutées pendant un téléchargement rejoignent la file.
  - La concurrence par défaut est **1** (séquentiel). Le réglage 1–100 reste disponible dans les Paramètres.
- **SteamCMD masqué et progression** — SteamCMD s'exécute avec une console masquée ; sa sortie est capturée et la taille de staging est surveillée pour rapporter pourcentage et vitesse. La progression apparaît sur la ligne et dans la barre globale en bas. La phase de connexion affiche `CONNEXION` ; le pourcentage commence quand SteamCMD prépare les fichiers. Les téléchargements en cours peuvent être annulés.
- **Onglet Mises à jour** — compare les mods installés aux métadonnées Workshop pour les versions RimWorld actuelle/cible et les avertissements de jeu plus récent ; les mises à jour vont directement dans la file active.
- **Onglet Installés/Bibliothèque** — liste les mods installés, résout les IDs Workshop, affiche l'état de téléchargement et les badges obsolète, doublon, cassé ou retiré.
- **Méthodes de téléchargement** — SteamCMD (bootstrap intégré, anonyme ; dossier géré au premier usage) ou client Steam (Steam doit être ouvert et le compte doit posséder RimWorld). Une licence manquante produit une erreur claire.
- **Corrections images et détails** — les images Workshop sont autorisées depuis les hôtes CDN Steam (`steamusercontent.com`, `steamstatic.com`, `akamaihd.net`, `steamcommunity.com`) ; les images en échec deviennent `NO IMG` ; tailles en Ko/Mo/Go et votes absents affichent `—`.

### Paramètres et interface

- **Six langues** — English, Türkçe, Deutsch, Français, Español, Русский ; le changement de langue met à jour toutes les fenêtres ouvertes instantanément.
- **Cinq thèmes** — Bleu, Graphite, Forêt, Papier et Glace.
- **Trois polices** — Inter, interface système (Segoe UI) et monospace (Consolas).
- **Chemins** — registre Steam + `libraryfolders.vdf`, manifestes Epic, registre GOG, Heroic, chemins Linux standards et scan limité des programmes ; choix manuel toujours possible.
- **Autres réglages** — méthode de téléchargement, téléchargements simultanés, limite d'historique, vidage du cache, vérification des mises à jour et panneau À propos.
- **Fenêtres séparées** — Paramètres et SteamCMD s'ouvrent dans leurs propres fenêtres Tauri.

### Sécurité et performance

- **Garde de chemins** — les chemins de mods sont validés avant lancement/écriture/suppression ; seuls le dossier Mods configuré, `ModsConfig.xml` et les dossiers de données de RimUI sont touchés.
- **Aucune écriture dans le cœur du jeu** — RimUI ne modifie pas `Data/Core`, ne patche pas les assemblies du jeu à l'exécution et ne réécrit pas les textures.
- **Analyse rapide** — scan single-flight en Rust, cache de scan de 10 secondes, cache de métadonnées SQLite, rendu UI par diff, mises à jour de file limitées et surveillance temporisée de `ModsConfig.xml`.
- **Aucune télémétrie** — RimUI n'envoie pas de données analytiques ; le réseau sert aux pages Steam Workshop, à SteamCMD, à la vérification des mises à jour et à la traduction optionnelle.

## Utilisation

1. **Premier lancement** — laisse RimUI détecter les chemins RimWorld ou choisis-les dans Paramètres.
2. **Construire l'ordre de chargement** — glisse les mods de la bibliothèque vers l'étagère active ou active-les depuis le menu de la carte. Les DLC restent dans leur groupe supérieur.
3. **Trier et valider** — TRIER trie selon les dépendances et règles ; VALIDER contrôle les dépendances manquantes, les cycles et les violations d'ordre.
4. **Enregistrer ou lancer** — sous Default, ENREGISTRER écrit la liste active dans `ModsConfig.xml` ; LANCER fait le contrôle, écrit l'espace de travail et démarre RimWorld. Les presets enregistrent leurs changements automatiquement.
5. **Profils et groupes** — crée un profil, enregistre-le, crée des groupes et exporte en `.rimui`, `.rml`, `ModsConfig.xml` ou `.txt` si besoin.
6. **Réparer les mods supprimés** — un mod actif supprimé reste en carte fantôme ; utilise son bouton de téléchargement ou la fenêtre des dépendances manquantes.
7. **Steam Workshop** — ouvre `[STEAMCMD]`, cherche ou parcourt, puis `AJOUTER À LA FILE` (attend DÉMARRER) ou `INSTALLER` (démarre tout de suite). Suis la progression dans l'onglet File.
8. **Rapports d'erreurs** — après un lancement raté, ouvre **Paramètres → Rapports**, choisis le log de session et lis le mod responsable / la correction.

## Notes SteamCMD et Workshop

- Le bootstrap SteamCMD est intégré au binaire et extrait dans `%LOCALAPPDATA%\RimWorldForge\steamcmd` au premier usage. Au premier lancement, SteamCMD se met à jour (environ 150 Mo).
- Un `steamcmd.exe` séparé peut être choisi dans les Paramètres ; RimUI cherche une installation existante avant d'installer une copie gérée.
- Les téléchargements utilisent `+login anonymous +workshop_download_item 294100 <id> +quit` dans un dossier temporaire unique, puis le contenu est déplacé vers le dossier Mods configuré. Une annulation tue l'arbre de processus SteamCMD.
- SteamCMD n'affiche pas de pourcentage exploitable pour les téléchargements Workshop ; RimUI estime la progression via le dossier de staging et le total `stage` dans `content_log.txt`. Le pourcentage est approximatif ; avec une concurrence supérieure à 1, c'est une moyenne des éléments actifs.
- La recherche et les détails ne demandent pas de clé API : les pages communauté sont scrapées et l'index JSON intégré est lu. Un accès réseau à Steam est nécessaire pour la recherche, les images et les téléchargements.
- Les consoles SteamCMD sont masquées avec `CREATE_NO_WINDOW` ; les appels auxiliaires `reg` et `tasklist` sont masqués aussi.

## Données et fichiers

| Élément | Emplacement |
|---|---|
| Mods RimWorld | Dossier Mods configuré (auto-détecté ou choisi dans Paramètres) |
| Configuration du jeu | `%USERPROFILE%\AppData\LocalLow\Ludeon Studios\RimWorld by Ludeon Studios\Config\ModsConfig.xml` |
| Profils | `%LOCALAPPDATA%\RimWorldModHelper\profiles.json` (localStorage sert de cache) |
| Cache de métadonnées | `%LOCALAPPDATA%\RimWorldModHelper\mods_cache.db` |
| SteamCMD géré | `%LOCALAPPDATA%\RimWorldForge\steamcmd` |
| Logs archivés | `%LOCALAPPDATA%\RimWorldForge\logs` |
| Paramètres et état UI | localStorage WebView (`app_settings`, langue, police, thème, préférences UI) |

RimUI n'écrit dans la configuration RimWorld et le dossier Mods que lorsque tu enregistres, appliques, télécharges ou lances. Les profils et fichiers de cache restent dans les dossiers de données locales de RimUI.

## Développement

Prérequis : Node.js 18+, Rust stable (fixé par `rust-toolchain.toml`), prérequis Tauri v2 (Windows : outils MSVC + WebView2 ; Linux : WebKitGTK, librsvg, patchelf, xdg-utils) et accès Internet pour les fonctions Workshop.

```bash
npm install
npm run tauri dev       # lancer en développement
npm run build           # vérification TypeScript + build Vite
npm run tauri build     # build natif
```

Les builds de release sont produits par GitHub Actions (**Actions → Release → Run workflow**). Le workflow construit les paquets Windows et Linux, crée la release et téléverse le ZIP portable Windows (`RimUI-<version>-windows-x64-portable.zip`) ainsi que les `.AppImage` et `.deb`.

### Structure du projet

```
src/                         Frontend TypeScript
  main.ts                    contrôleur, fermeture, profils, lancement
  components/mod-list/       étagères, cartes, glisser-déposer, panneau de détail
  components/shared/         Toast, ErrorModal, ConfirmModal et UI commune
  store/                     modStore, profileStore, settingsStore
  services/                  modService, modListIO, i18nService, windowManager,
                             tauriBridge, modRefStore, libraryService, updater,
                             scenarioService, replacements, gameErrors
  ui/                        apparence, thèmes, sélection, dialogues export/màj
  windows/steamcmd/          navigateur Workshop, bibliothèque, file, progression
  windows/settings/          panneaux de paramètres et rapports d'erreurs
  i18n/                      dictionnaires tr, en, de, fr, es, ru
  styles/                    tokens de design et styles de composants
src-tauri/src/               Backend Rust
  lib.rs                     commandes Tauri, plugins, callback single-instance
  mod_engine/                xml_parser, sorter, community_rules, replacements, safe_path
  data_store/                cache (SQLite)
  path_detect.rs             détection des chemins (Steam/Epic/GOG/Heroic/Linux)
  child_env.rs               utilitaire console masquée et kill de l'arbre de processus
  steamcmd.rs                bootstrap SteamCMD, téléchargements, moniteur
  steamworks_dl.rs           téléchargement via client Steam
  workshop.rs                recherche/détails/versions/traduction Workshop
  game.rs, library.rs        lancement/état du jeu et opérations bibliothèque
  log_doctor/                analyse des logs RimWorld, rapports et archive
  scenarios.rs               reconnaissance et validation des scénarios
  self_update.rs             vérification et installation des mises à jour
  resources/steamcmd.zip     bootstrap SteamCMD intégré
src-tauri/capabilities/      permissions ACL Tauri (fermer/destroy, etc.)
```

## Dépannage

- **Avertissement SmartScreen** — builds non signés ; choisis « Informations complémentaires → Exécuter quand même » uniquement pour un fichier téléchargé depuis la page Releases officielle.
- **Pas de fenêtre SteamCMD** — normal. SteamCMD tourne masqué ; surveille l'onglet File et la barre de progression en bas. Le premier lancement peut être long pendant la mise à jour de SteamCMD.
- **La progression reste à 0 quelques secondes** — SteamCMD se connecte à Steam. La ligne affiche `CONNEXION` ; le pourcentage commence après le staging.
- **Dépendance manquante** — lance VALIDER ou LANCER ; les mods installés sont activés/proposés automatiquement et les manquants peuvent être téléchargés par ID Workshop. Si un fantôme n'a pas d'ID Workshop, le bouton signale que l'ID n'a pas pu être résolu.
- **RimWorld a réinitialisé la liste sur Core-only** — arrive généralement après une erreur de chargement d'un mod. RimUI garde la liste et avertit ; ouvre **Paramètres → Rapports** pour voir le mod responsable, désactive-le puis enregistre/relance.
- **Le jeu ne démarre pas ou plante au chargement** — consulte le rapport le plus récent ; les mods pour une version RimWorld plus récente sont marqués avant lancement et les crashs mémoire sont expliqués.
- **Pas de deuxième fenêtre** — Paramètres et SteamCMD sont des fenêtres uniques ; les réouvrir focalise l'existante. Relancer `RimUI.exe` restaure et focalise la fenêtre principale au lieu de créer une autre instance.
- **Les images Workshop ne chargent pas** — vérifie l'accès Internet au CDN d'images Steam. Une image en échec est remplacée par `NO IMG`.
- **La méthode client Steam échoue** — Steam doit être ouvert et le compte connecté doit posséder RimWorld. Utilise SteamCMD sinon.
- **Linux : SteamCMD ne démarre pas** — installe les bibliothèques 32 bits (`lib32gcc-s1`) et vérifie que l'AppImage est exécutable.
- **Mise à jour intégrée sur `.deb`** — les installations `.deb` ouvrent la page de release ; télécharge le nouveau `.deb` depuis cette page.

## Licence

MIT
