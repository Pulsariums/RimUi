<p align="center">
  <img src="public/rimui-mark.svg" width="96" alt="Logotipo de RimUI" />
</p>

# RimUI

> Un gestor de mods de escritorio rápido, oscuro e industrial para RimWorld — **Tauri 2 + TypeScript + Rust**.

RimUI gestiona listas grandes de mods en dos estantes, mantiene el orden de carga consciente de las dependencias y reúne perfiles, biblioteca de mods, informes de errores, navegador de Steam Workshop y seis idiomas en una sola ventana nativa. Diseñado para 1.300+ mods: el escaneo, el ordenado y el renderizado siguen siendo fluidos.

**Idioma:** [English](README.md) · [Türkçe](README.tr.md) · [Deutsch](README.de.md) · [Français](README.fr.md) · [Español](README.es.md) · [Русский](README.ru.md)

## Descarga

Consigue la última versión en **[Releases](https://github.com/Pulsariums/RimUi/releases/latest)**.

- **Windows x64:** descomprime el ZIP portátil y ejecuta `RimUI.exe`, o usa el instalador. El ZIP portátil no necesita instalador.
- **Linux x64:** descarga el `.AppImage`, hazlo ejecutable (`chmod +x`) y ejecútalo, o instala el `.deb`. SteamCMD necesita bibliotecas de 32 bits (`lib32gcc-s1` en Debian/Ubuntu).
- **Requisito:** Microsoft Edge WebView2 Runtime (normalmente instalado en Windows 10/11) y acceso a Internet para las funciones de Workshop.
- Las notas de versión y el SHA-256 se publican en la página de release.
- Las compilaciones no están firmadas; SmartScreen puede avisar en el primer inicio.
- RimUI es de instancia única: un segundo inicio restaura y enfoca la ventana existente. Ajustes y SteamCMD son ventanas separadas y se reabren al frente en lugar de duplicarse.

## Actualizaciones

RimUI busca una versión nueva al iniciar y en **Ajustes → Acerca de**. **Instalar y reiniciar** la descarga, verifica su SHA-256 y reinicia la aplicación (Windows y AppImage; `.deb` abre la página de descarga). Las versiones 1.0.9 y anteriores deben reemplazarse una vez a mano.

## Capturas de pantalla

![Pantalla principal — centro de comandos, dos estantes, detalle del mod](docs/screenshots/main-en.png)

| Ajustes | Steam Workshop |
|---|---|
| ![Ajustes — idioma, rutas, método de descarga](docs/screenshots/settings-en.png) | ![Steam Workshop — navegador, detalle, cola de descargas](docs/screenshots/steamcmd-en.png) |

## Funciones

### Espacio de trabajo de mods

- **Dos estantes** — Biblioteca (pasivos) y orden de carga activo uno al lado del otro; arrastrar y soltar entre estantes o dentro del estante activo con un marcador de inserción naranja.
- **Búsqueda, filtros y orden** — búsqueda de texto completo, filtro de origen (Todos / Workshop / Local / Externo / DLC / Muertos / Escenarios), filtro de versión de RimWorld y orden por orden de carga, nombre, autor, última modificación, número de dependencias o estado de error.
- **Gestión de DLC** — las expansiones oficiales tienen su propio grupo superior en ambos estantes, aspecto distinto, su nombre real y una insignia `DLC`. El estado de expandir/contraer se guarda por estante.
- **Grupos personalizados** — crear, renombrar y eliminar grupos; añadir o quitar mods desde el menú de la tarjeta. Los grupos se guardan con el perfil.
- **Detalle del mod** — inspector a la derecha con vista previa, metadatos, dependencias, dependientes inversos, descripción y errores de la última sesión.
- **Número de dependencias inversas** — la tarjeta muestra cuántos mods activos dependen de ella; el inspector los lista. El recuento se hace solo dentro de la lista activa.
- **Fantasmas de mods borrados** — si un mod activo desaparece del disco, su tarjeta permanece en el estante activo como `SILINMIS`/muerto. Se guardan el ID de paquete, el nombre visible y el ID de Workshop para volver a descargarlo desde la tarjeta.
- **Actualización en vivo** — la carpeta Mods se vuelve a escanear al recuperar el foco, cada 60 segundos mientras está visible y con el botón de actualizar del estante.
- **Soporte de escenarios** — los archivos de escenario se reconocen, se agrupan por separado y se comprueban por contenido faltante; se pueden exportar como `.rsc` junto a una lista de mods.

### Orden de carga, guardado e inicio

- **Motor de dependencias y reglas** — analiza formatos `About.xml` de RimWorld (`<dependencies>`, `<modDependencies>`, `<modDependenciesByVersion>`), `loadBefore` / `loadAfter` y reglas comunitarias de RimSort en un mismo grafo. Una lista correcta no se cambia; las reglas en conflicto se omiten.
- **Orden determinista** — escalonado estilo RimSort + orden topológico (Kahn) con desempate estable por orden activo y detección de ciclos.
- **Validar orden** — comprueba dependencias faltantes, ciclos y violaciones de orden. Las dependencias instaladas pero inactivas se ofrecen/activan; las faltantes pueden descargarse del Workshop por Steam ID (insignia DLC incluida).
- **Guardar e Iniciar** — **Default** es la lista del juego y solo cambia al guardar; los **presets** guardan cada cambio automáticamente, y su orden visible está separado del orden de juego calculado. **Iniciar** guarda el espacio de trabajo en `ModsConfig.xml` y Default, y luego arranca RimWorld. Mientras el juego está abierto, el botón pasa a **Cerrar juego** y puede detenerlo tras confirmar.
- **Comprobación previa** — se comprueban dependencias faltantes; la versión del juego se compara con los objetivos de los mods y se marcan los mods hechos para un juego más nuevo. Iniciar no ordena; ordenar es siempre una acción ORDENAR aparte.
- **Vigilancia de ModsConfig** — los cambios externos en `ModsConfig.xml` se reflejan con debounce. Si RimWorld restablece el archivo a solo Core tras un error de carga, RimUI conserva la lista activa y muestra un aviso.
- **Cierre seguro** — con un espacio Default sin guardar, al cerrar pregunta **Guardar y salir / Salir sin guardar / Cancelar**; los fallos al guardar o cerrar se notifican.

### Perfiles, historial y biblioteca

- **Perfiles (presets)** — crear, guardar, aplicar, duplicar, renombrar y eliminar; la copia de trabajo se mantiene separada de Default.
- **Importar / exportar** — `.rimui` (grupos + archivos de mods), listas `.rml` legibles, `ModsConfig.xml` y `.txt`; los IDs duplicados y entradas desconocidas se resuelven al importar.
- **Deshacer / Rehacer** — historial persistente por perfil, 30 pasos por defecto; barra de herramientas o `Ctrl+Z`, `Ctrl+Y`, `Ctrl+Shift+Z`.
- **Pestaña Biblioteca** — todos los mods en disco en una vista: añadir carpetas o ZIP, empaquetar mods seleccionados o un preset en ZIP, agrupar/favoritos, borrar a la papelera, filtrar duplicados / rotos / obsoletos / retirados del Workshop y ver actualizaciones de Workshop.
- **Escenarios y paquetes de mods** — pestaña de escenarios, avisos de contenido faltante y empaquetado de mods/presets seleccionados.

### Informes de errores y log doctor

- **Informes de registros** — lee los registros actual, anterior y de fallos de RimWorld (`Player.log`, `Player-prev.log`, carpetas de crash), archiva sesiones antiguas como ZIP y las lista en **Ajustes → Informes**.
- **Mods responsables** — los errores se atribuyen a los mods que los causan, se agrupan por gravedad y se explican con una corrección clara por tarjeta; los errores relacionados y mods sospechosos se marcan.
- **Acciones** — copiar el error, abrir un informe de GitHub prerrellenado, ir a la tarjeta del mod, desactivar/borrar sospechosos o buscar un reemplazo para mods abandonados.
- **Explicaciones de memoria y versión** — los fallos por falta de memoria y errores de RimWorld 1.7 se explican con claridad; los mods para un juego más nuevo se avisan antes de iniciar.

### Steam Workshop y descargas

- **Navegador Workshop** — búsqueda, filtros de sección y orden, resultados paginados; una búsqueda vacía carga la lista predeterminada. Los detalles se guardan 10 minutos en caché.
- **Panel de detalle** — autor, valoración, suscriptores, tamaño, última actualización, descripción, galería con zoom/arrastre, botón de traducción y **Abrir en Workshop**.
- **Cola con permiso de inicio explícito** —
  - `AÑADIR A LA COLA` (`KUYRUĞA EKLE`) añade el mod en estado **Esperando inicio** (`İZİN BEKLİYOR`); no lo descarga aún.
  - `INSTALAR AHORA` (`HEMEN İNDİR`) lo añade y lo inicia de inmediato.
  - En la pestaña Cola, cada fila en espera tiene su botón **INICIAR**; `INICIAR PENDIENTES` inicia todas las pendientes. Las filas añadidas durante una descarga se suman a la cola.
  - La concurrencia predeterminada es **1** (secuencial). El ajuste 1–100 sigue disponible en Ajustes.
- **SteamCMD oculto y progreso** — SteamCMD se ejecuta con consola oculta; su salida se captura y se vigila el tamaño de staging para mostrar porcentaje y velocidad. El progreso aparece en la fila y en la barra global inferior. La fase de conexión muestra `CONECTANDO`; el porcentaje empieza cuando SteamCMD prepara archivos. Las descargas en curso se pueden cancelar.
- **Pestaña Actualizaciones** — compara mods instalados con metadatos de Workshop para versiones actual/objetivo de RimWorld y avisos de juego más nuevo; las actualizaciones van directas a la cola viva.
- **Pestaña Instalados/Biblioteca** — lista mods instalados, resuelve IDs de Workshop, muestra estado de descarga e insignias de obsoleto, duplicado, roto o retirado.
- **Métodos de descarga** — SteamCMD (bootstrap integrado, anónimo; carpeta gestionada al primer uso) o cliente de Steam (Steam debe estar abierto y la cuenta debe tener RimWorld). La falta de licencia muestra un error claro.
- **Correcciones de imagen y detalle** — las imágenes de Workshop se permiten desde hosts CDN de Steam (`steamusercontent.com`, `steamstatic.com`, `akamaihd.net`, `steamcommunity.com`); las fallidas pasan a `NO IMG`; tamaños en KB/MB/GB y votos ausentes muestran `—`.

### Ajustes e interfaz

- **Seis idiomas** — English, Türkçe, Deutsch, Français, Español, Русский; cambiar el idioma actualiza al instante todas las ventanas abiertas.
- **Cinco temas** — Azul, Grafito, Bosque, Papel y Hielo.
- **Tres fuentes** — Inter, interfaz del sistema (Segoe UI) y monoespaciada (Consolas).
- **Rutas** — registro de Steam + `libraryfolders.vdf`, manifiestos de Epic, registro de GOG, Heroic, rutas estándar de Linux y escaneo limitado de programas; siempre se puede elegir manualmente.
- **Otros ajustes** — método de descarga, descargas simultáneas, límite de historial, limpieza de caché, comprobación de actualizaciones y panel Acerca de.
- **Ventanas separadas** — Ajustes y SteamCMD se abren en sus propias ventanas Tauri.

### Seguridad y rendimiento

- **Protección de rutas** — las rutas de mods se validan antes de iniciar/escribir/borrar; solo se tocan la carpeta Mods configurada, `ModsConfig.xml` y las carpetas de datos de RimUI.
- **Sin escrituras en el núcleo del juego** — RimUI no modifica `Data/Core`, no parchea assemblies en tiempo de ejecución ni reescribe texturas.
- **Escaneo rápido** — escaneo single-flight en Rust, caché de 10 segundos, caché de metadatos SQLite, renderizado de UI por diff, actualizaciones de cola limitadas y vigilancia con debounce de `ModsConfig.xml`.
- **Sin telemetría** — RimUI no envía analíticas; la red se usa para páginas de Steam Workshop, SteamCMD, comprobación de actualizaciones y traducción opcional.

## Uso

1. **Primer inicio** — deja que RimUI detecte las rutas de RimWorld o elígelas en Ajustes.
2. **Construir el orden de carga** — arrastra mods de la biblioteca al estante activo o actívalos desde el menú de la tarjeta. Los DLC permanecen en su grupo superior.
3. **Ordenar y validar** — ORDENAR ordena por dependencias y reglas; VALIDAR comprueba dependencias faltantes, ciclos y violaciones de orden.
4. **Guardar o iniciar** — en Default, GUARDAR escribe la lista activa en `ModsConfig.xml`; INICIAR hace la comprobación, escribe el espacio de trabajo e inicia RimWorld. Los presets guardan sus cambios automáticamente.
5. **Perfiles y grupos** — crea un perfil, guárdalo, crea grupos y expórtalo como `.rimui`, `.rml`, `ModsConfig.xml` o `.txt` cuando haga falta.
6. **Reparar mods borrados** — un mod activo borrado queda como tarjeta fantasma; pulsa su botón de descarga o usa el diálogo de dependencias faltantes.
7. **Steam Workshop** — abre `[STEAMCMD]`, busca o explora, y luego `AÑADIR A LA COLA` (espera INICIAR) o `INSTALAR AHORA` (inicia de inmediato). Sigue el progreso en la pestaña Cola.
8. **Informes de errores** — tras un inicio fallido, abre **Ajustes → Informes**, elige el registro de sesión y lee el mod responsable / la corrección.

## Notas de SteamCMD y Workshop

- El bootstrap de SteamCMD está integrado en el binario y se extrae a `%LOCALAPPDATA%\RimWorldForge\steamcmd` al primer uso. En el primer arranque SteamCMD se actualiza (unos 150 MB).
- Se puede elegir otro `steamcmd.exe` en Ajustes; RimUI busca una instalación existente antes de instalar una copia gestionada.
- Las descargas usan `+login anonymous +workshop_download_item 294100 <id> +quit` en una carpeta temporal única; después el contenido se mueve a la carpeta Mods configurada. Cancelar una descarga mata el árbol de procesos de SteamCMD.
- SteamCMD no imprime un porcentaje útil en descargas de Workshop; RimUI estima el progreso desde la carpeta de staging y el total `stage` en `content_log.txt`. El porcentaje es aproximado; con concurrencia mayor que 1 es un promedio de los elementos activos.
- La búsqueda y los detalles no necesitan clave API: se hace scraping de páginas de la comunidad y se lee el índice JSON incrustado. Se requiere acceso de red a Steam para búsqueda, imágenes y descargas.
- Las consolas de SteamCMD se ocultan con `CREATE_NO_WINDOW`; las llamadas auxiliares `reg` y `tasklist` también se ocultan.

## Datos y archivos

| Elemento | Ubicación |
|---|---|
| Mods de RimWorld | Carpeta Mods configurada (detectada automáticamente o elegida en Ajustes) |
| Configuración del juego | `%USERPROFILE%\AppData\LocalLow\Ludeon Studios\RimWorld by Ludeon Studios\Config\ModsConfig.xml` |
| Perfiles | `%LOCALAPPDATA%\RimWorldModHelper\profiles.json` (localStorage se usa como caché) |
| Caché de metadatos | `%LOCALAPPDATA%\RimWorldModHelper\mods_cache.db` |
| SteamCMD gestionado | `%LOCALAPPDATA%\RimWorldForge\steamcmd` |
| Registros archivados | `%LOCALAPPDATA%\RimWorldForge\logs` |
| Ajustes y estado de UI | localStorage de WebView (`app_settings`, idioma, fuente, tema, preferencias de UI) |

RimUI solo escribe en la configuración de RimWorld y en la carpeta Mods cuando guardas, aplicas, descargas o inicias. Los perfiles y archivos de caché permanecen en las carpetas de datos locales de RimUI.

## Desarrollo

Requisitos: Node.js 18+, Rust stable (fijado por `rust-toolchain.toml`), requisitos de Tauri v2 (Windows: herramientas MSVC + WebView2; Linux: WebKitGTK, librsvg, patchelf, xdg-utils) y acceso a Internet para funciones de Workshop.

```bash
npm install
npm run tauri dev       # ejecutar en desarrollo
npm run build           # comprobación TypeScript + build de producción Vite
npm run tauri build     # build nativo
```

Las compilaciones de release las producen GitHub Actions (**Actions → Release → Run workflow**). El flujo construye paquetes de Windows y Linux, crea el release y sube el ZIP portátil de Windows (`RimUI-<versión>-windows-x64-portable.zip`) y los `.AppImage` / `.deb` de Linux.

### Estructura del proyecto

```
src/                         Frontend TypeScript
  main.ts                    controlador, cierre, perfiles, inicio
  components/mod-list/       estantes, tarjetas, arrastrar y soltar, detalle
  components/shared/         Toast, ErrorModal, ConfirmModal y UI común
  store/                     modStore, profileStore, settingsStore
  services/                  modService, modListIO, i18nService, windowManager,
                             tauriBridge, modRefStore, libraryService, updater,
                             scenarioService, replacements, gameErrors
  ui/                        apariencia, temas, selección, diálogos export/update
  windows/steamcmd/          navegador Workshop, biblioteca, cola y progreso
  windows/settings/          paneles de ajustes e informes de errores
  i18n/                      diccionarios tr, en, de, fr, es, ru
  styles/                    tokens de diseño y estilos de componentes
src-tauri/src/               Backend Rust
  lib.rs                     comandos Tauri, plugins, callback single-instance
  mod_engine/                xml_parser, sorter, community_rules, replacements, safe_path
  data_store/                cache (SQLite)
  path_detect.rs             detección de rutas (Steam/Epic/GOG/Heroic/Linux)
  child_env.rs               auxiliar de consola oculta y kill del árbol de procesos
  steamcmd.rs                bootstrap de SteamCMD, descargas, monitor
  steamworks_dl.rs           descarga mediante cliente Steam
  workshop.rs                búsqueda/detalles/versiones/traducción Workshop
  game.rs, library.rs        inicio/estado del juego y operaciones de biblioteca
  log_doctor/                análisis de logs de RimWorld, informes y archivo
  scenarios.rs               reconocimiento y validación de escenarios
  self_update.rs             comprobación e instalación de actualizaciones
  resources/steamcmd.zip     bootstrap de SteamCMD incrustado
src-tauri/capabilities/      permisos ACL de Tauri (cerrar/destroy, etc.)
```

## Solución de problemas

- **Aviso de SmartScreen** — las compilaciones no están firmadas; elige «Más información → Ejecutar de todos modos» solo si descargaste el archivo de la página oficial de Releases.
- **No aparece la ventana de SteamCMD** — es lo esperado. SteamCMD se ejecuta oculto; mira la pestaña Cola y la barra de progreso inferior. El primer inicio puede tardar mientras SteamCMD se actualiza.
- **El progreso se queda en 0 unos segundos** — SteamCMD se está conectando a Steam. La fila muestra `CONECTANDO`; el porcentaje empieza tras el staging.
- **Falta una dependencia** — ejecuta VALIDAR o INICIAR; los mods instalados se activan/ofrecen automáticamente y los faltantes se pueden descargar por ID de Workshop. Si un fantasma no tiene ID de Workshop, el botón avisa de que no se pudo resolver.
- **RimWorld restableció la lista a solo Core** — suele ocurrir tras un error de carga de un mod. RimUI conserva la lista y avisa; abre **Ajustes → Informes** para ver el mod responsable, desactívalo y vuelve a guardar/iniciar.
- **El juego no arranca o falla al cargar** — revisa el informe más reciente; los mods para una versión más nueva de RimWorld se marcan antes de iniciar y los fallos de memoria se explican.
- **No se abren dos ventanas** — Ajustes y SteamCMD son ventanas únicas; reabrirlas enfoca la existente. Un segundo `RimUI.exe` restaura y enfoca la ventana principal en lugar de crear otra instancia.
- **Las imágenes de Workshop no cargan** — comprueba el acceso a Internet al CDN de imágenes de Steam. Una imagen fallida se sustituye por `NO IMG`.
- **Falla el método del cliente Steam** — Steam debe estar abierto y la cuenta conectada debe poseer RimWorld. Usa SteamCMD si no quieres usar el cliente.
- **Linux: SteamCMD no arranca** — instala bibliotecas de 32 bits (`lib32gcc-s1`) y asegúrate de que el AppImage sea ejecutable.
- **Actualización integrada en `.deb`** — las instalaciones `.deb` abren la página de release; descarga el nuevo `.deb` desde allí.

## Licencia

MIT
