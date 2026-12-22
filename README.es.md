# RimUI

> Un gestor de mods de escritorio rápido, oscuro e industrial para RimWorld — **Tauri 2 + TypeScript + Rust**.

RimUI gestiona más de 1300 mods en dos estantes, mantiene el orden de carga consciente de las dependencias y reúne perfiles, un navegador del Workshop de Steam y seis idiomas en una sola ventana nativa. Diseñado para listas grandes: el escaneo, la ordenación y el renderizado siguen siendo ágiles.

**Idioma:** [English](README.md) · [Türkçe](README.tr.md) · [Deutsch](README.de.md) · [Français](README.fr.md) · [Español](README.es.md) · [Русский](README.ru.md)

## Descarga

Descarga el ZIP portátil para Windows x64 de la [última versión](https://github.com/Pulsariums/RimUi/releases/latest), extráelo y ejecuta `RimUI.exe`. Sin instalador. Requiere Microsoft Edge WebView2 Runtime (normalmente ya instalado en Windows 10/11).

Linux x64: descarga la `.AppImage`, hazla ejecutable (`chmod +x`) y ábrela, o instala el `.deb`. SteamCMD necesita bibliotecas de 32 bits (Debian/Ubuntu: `lib32gcc-s1`).

## Actualizaciones

RimUI busca versiones nuevas al iniciar y en Ajustes → Acerca de. La instalación descarga la actualización, verifica su SHA-256 y reinicia la aplicación (Windows y AppImage; el `.deb` abre la página de descarga). La 1.0.9 y anteriores deben reemplazarse una vez a mano.

## Capturas de pantalla

![Pantalla principal — centro de comando, dos estantes, detalle del mod](docs/screenshots/main-en.png)

| Ajustes | Workshop de Steam |
|---|---|
| ![Ajustes — idioma, rutas, método de descarga](docs/screenshots/settings-en.png) | ![Workshop de Steam — navegador, detalle, cola de descarga](docs/screenshots/steamcmd-en.png) |

## Funciones

- **Dos estantes** — Biblioteca (pasiva) ↔ orden de carga activo; arrastrar y soltar con marcador de inserción naranja.
- **Búsqueda y filtros** — búsqueda de texto completo, filtro de origen (Todo / Workshop / Local / Externo / DLC / Muerto), filtro de versión de RimWorld y orden por orden de carga, nombre, autor, última modificación o número de dependencias.
- **Perfiles (presets)** — crear, guardar, aplicar, duplicar, renombrar, eliminar; copia de trabajo separada de Default; importar/exportar `.rimui` (groups + mod files), `.rml`, `ModsConfig.xml`, `.txt`.
- **Orden por reglas** — reglas de los mods (`About.xml`), reglas comunitarias de RimSort y dependencias en un solo grafo; una lista correcta no cambia.
- **Guardar e Iniciar** — Default es la lista del juego y solo cambia al guardar; los presets se guardan solos. Un preset se organiza como quieras; el orden de carga del juego se calcula aparte. Iniciar guarda y abre el juego.
- **Informes de errores** — lee los registros de RimWorld, nombra los mods responsables y explica el problema.
- **Cinco temas** — azul, grafito, bosque, papel y hielo.
- **Validar orden** — aviso de éxito; diálogo de dependencias faltantes que activa las presentes y descarga el resto del Workshop (incluye etiqueta DLC); errores de ciclo; violaciones de orden con sugerencia SORT.
- **Deshacer / Rehacer** — historial persistente, 30 pasos por defecto.
- **Workshop de Steam** — búsqueda (tendencias con búsqueda vacía), filtros, detalles en caché, lightbox de galería con zoom de rueda y arrastre, cola por lotes, 1–100 descargas simultáneas (3 por defecto), pestaña de actualizaciones.
- **Biblioteca** — todos los mods del disco en una ventana: añade soltando carpetas o ZIP, empaqueta mods o un preset completo en ZIP, agrupa, marca favoritos, borra a la papelera y ve qué mods de Workshop tienen actualización.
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
6. Biblioteca → Workshop → Explorar → añadir a la cola → descargar.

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
