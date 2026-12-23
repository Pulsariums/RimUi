mod child_env;
pub mod data_store;
pub mod mod_engine;
mod library;
mod scenarios;
mod net;
mod workshop_records;
mod log_doctor;
mod path_detect;
mod self_update;
pub mod steamcmd;
pub mod steamworks_dl;
pub mod workshop;

use data_store::cache::CacheEngine;
use mod_engine::xml_parser::{parse_mods_config_xml, ModMetadata, ModsConfig};
use mod_engine::orchestrator::write_mods_config_atomic;
use mod_engine::fs_watcher::start_mods_config_watcher;
use mod_engine::safe_path;

use steamcmd::SteamCmdManager;
use workshop::{WorkshopDetails, WorkshopItem};

use std::time::{Duration, Instant};

/// Aynı anda gelen mod tarama isteklerini seri hale getirir.
static SCAN_GUARD: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Kısa süreli tarama sonucu: aynı (mods_dir, db_path) için tekrar taramayı önler.
static SCAN_CACHE: std::sync::Mutex<Option<(String, String, Instant, Vec<ModMetadata>)>> =
    std::sync::Mutex::new(None);
const SCAN_CACHE_TTL: Duration = Duration::from_secs(10);

pub(crate) fn invalidate_scan_cache() {
    if let Ok(mut guard) = SCAN_CACHE.lock() {
        *guard = None;
    }
}

#[derive(serde::Serialize, Debug)]
pub struct DetectedPaths {
    pub mods_path: Option<String>,
    pub config_path: Option<String>,
    pub executable_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub game_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exe_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workshop_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub steamcmd_path: Option<String>,
}

// Learn more about Tauri commands at https://tauri.app/develop/calling-rust/
/// Yeni sürümü indirip yerine koyar; yeniden başlatmayı arayüz `restart_app` ile yapar.
#[tauri::command]
async fn install_update(window: tauri::Window, version: String) -> Result<(), String> {
    self_update::install(window, version).await
}

/// Oyunun hata kayıtları (son oturum, önceki oturum, çökmeler), yeniden eskiye.
#[tauri::command]
async fn list_game_logs() -> Result<Vec<log_doctor::reports::Report>, String> {
    tokio::task::spawn_blocking(log_doctor::reports::list).await.map_err(|e| e.to_string())
}

#[tauri::command]
async fn analyze_game_log(id: String, mods: Vec<log_doctor::ModRef>) -> Result<log_doctor::Analysis, String> {
    tokio::task::spawn_blocking(move || log_doctor::analyze_report(&id, &mods)).await.map_err(|e| e.to_string())?
}

/// SteamCMD indirmesini gerçekten durdurur; başlamamış indirmede `false`.
#[tauri::command]
async fn cancel_download(mod_id: String) -> bool {
    tokio::task::spawn_blocking(move || steamcmd::cancel(&mod_id)).await.unwrap_or(false)
}

/// Kurulu oyunun sürümü ("1.6"); dosya okunamazsa boş.
#[tauri::command]
fn game_version(mods_dir: String) -> Option<String> {
    let text = std::fs::read_to_string(std::path::Path::new(&mods_dir).parent()?.join("Version.txt")).ok()?;
    mod_engine::xml_parser::minor_version(&text)
}

#[tauri::command]
fn restart_app(app: tauri::AppHandle) {
    app.restart();
}

#[tauri::command]
async fn read_text_file(path: String) -> Result<String, String> {
    let p = path.clone();
    tokio::task::spawn_blocking(move || {
        std::fs::read_to_string(&p).map_err(|e| format!("Dosya okunamadı '{}': {}", p, e))
    })
    .await
    .map_err(|e| format!("Task join error: {}", e))?
}

#[tauri::command]
async fn write_text_file(path: String, content: String) -> Result<(), String> {
    let p = path.clone();
    tokio::task::spawn_blocking(move || {
        // IS-01: yalnız uygulama veri dizini veya ModsConfig.xml hedefi.
        safe_path::ensure_app_data_dir();
        let target = safe_path::guarded_write_target(&p)?;
        let fail = |e: std::io::Error| format!("Dosya yazılamadı '{}': {}", target.display(), e);
        // Yazım yarıda kesilirse eski dosya bozulmasın: yanına yaz, sonra yerine koy.
        let mut tmp = target.clone().into_os_string();
        tmp.push(".tmp");
        std::fs::write(&tmp, content).map_err(fail)?;
        std::fs::rename(&tmp, &target).map_err(fail)
    })
    .await
    .map_err(|e| format!("Task join error: {}", e))?
}

#[tauri::command]
fn detect_rimworld_paths() -> DetectedPaths {
    path_detect::detect_rimworld_paths()
}

/// Command to scan RimWorld mods. Uses the SQLite database cache under the hood.
/// Tarama ilerlemesini "mods-scan-progress" olayıyla frontend'e iletir
/// (ana sayfa skeleton aşama göstergesi bu olayla beslenir).
#[derive(Clone, serde::Serialize)]
pub struct ScanProgressPayload {
    pub current: usize,
    pub total: usize,
}

/// Resmî DLC'ler. Core oyunun kendisidir, mod olarak listelenmez.
fn is_official_dlc(id: &str) -> bool {
    matches!(
        id.trim().to_ascii_lowercase().as_str(),
        "ludeon.rimworld.royalty"
            | "ludeon.rimworld.ideology"
            | "ludeon.rimworld.biotech"
            | "ludeon.rimworld.anomaly"
            | "ludeon.rimworld.odyssey"
            | "ludeon.royalty"
            | "ludeon.ideology"
            | "ludeon.biotech"
            | "ludeon.anomaly"
            | "ludeon.odyssey"
    )
}

#[tauri::command]
async fn scan_mods(window: tauri::Window, mods_dir: String, db_path: String) -> Result<Vec<ModMetadata>, String> {
    // Hızlı yol: taze önbellek varsa hiç tarama yapma.
    if let Ok(guard) = SCAN_CACHE.lock() {
        if let Some((cached_dir, cached_db, at, mods)) = guard.as_ref() {
            if cached_dir == &mods_dir && cached_db == &db_path && at.elapsed() < SCAN_CACHE_TTL {
                return Ok(mods.clone());
            }
        }
    }

    let _guard = SCAN_GUARD.lock().await;

    // Kilidi beklerken başka tarama bitmiş olabilir; tekrar kontrol et.
    if let Ok(guard) = SCAN_CACHE.lock() {
        if let Some((cached_dir, cached_db, at, mods)) = guard.as_ref() {
            if cached_dir == &mods_dir && cached_db == &db_path && at.elapsed() < SCAN_CACHE_TTL {
                return Ok(mods.clone());
            }
        }
    }

    // Önizleme görselleri: ev dizini dışındaki (ör. D:\SteamLibrary) kütüphaneler de okunabilsin.
    let _ = tauri::Manager::asset_protocol_scope(&window).allow_directory(&mods_dir, true);

    let scope = window.clone();
    let mods_dir_for_scan = mods_dir.clone();
    let db_path_for_scan = db_path.clone();
    let result = tokio::task::spawn_blocking(move || {
        let engine = CacheEngine::new(&db_path_for_scan)?;
        use tauri::Emitter;
        // Throttle: her modda değil, en fazla ~7/sn emit (UI gecikmesin)
        let mut last_emit = std::time::Instant::now() - std::time::Duration::from_secs(1);
        let mut scanned = engine.scan_directory_with_progress(&mods_dir_for_scan, move |current, total| {
            let now = std::time::Instant::now();
            if current == total || now.duration_since(last_emit) >= std::time::Duration::from_millis(150) {
                last_emit = now;
                let _ = window.emit("mods-scan-progress", ScanProgressPayload { current, total });
            }
        })?;

        // Mods klasörünün kardeşi Data: resmî DLC'ler oradadır.
        let mods_path = std::path::Path::new(&mods_dir_for_scan);
        if let Some(game_root) = mods_path.parent() {
            let data_dir = game_root.join("Data");
            if data_dir.is_dir() {
                let _ = tauri::Manager::asset_protocol_scope(&scope).allow_directory(&data_dir, true);
                match engine.scan_directory(&data_dir) {
                    Ok(extra_mods) => {
                        for extra in extra_mods {
                            if !is_official_dlc(&extra.package_id) {
                                continue;
                            }
                            let already = scanned
                                .iter()
                                .any(|m| m.package_id.eq_ignore_ascii_case(&extra.package_id));
                            if !already {
                                scanned.push(extra);
                            }
                        }
                    }
                    Err(err) => {
                        eprintln!("[scan] Data klasörü taranamadı ({:?}): {}", data_dir, err);
                    }
                }
            }
        }

        let game_version = mods_path
            .parent()
            .and_then(|root| std::fs::read_to_string(root.join("Version.txt")).ok())
            .and_then(|raw| mod_engine::xml_parser::minor_version(&raw));
        for m in &mut scanned {
            m.resolve_version(game_version.as_deref());
            if !m.is_dlc {
                let dir = std::path::Path::new(&m.dir_path);
                m.workshop_id = library::workshop_id_of(dir);
                m.mtime = library::modified_ms(dir);
            }
        }
        Ok(scanned)
    })
    .await
    .map_err(|e| format!("Task join error: {}", e))?;

    if let Ok(ref mods) = result {
        if let Ok(mut guard) = SCAN_CACHE.lock() {
            *guard = Some((mods_dir, db_path, Instant::now(), mods.clone()));
        }
    }
    result
}

/// Aktif listeyi bağımlılık, About.xml ve topluluk kurallarına göre sıralar.
#[tauri::command]
fn sort_mods_rimworld(mods: Vec<mod_engine::sorter::SortMod>) -> mod_engine::sorter::SortResult {
    mod_engine::community_rules::with_rules(|rules| mod_engine::sorter::sort(&mods, rules))
}

/// Command to read ModsConfig.xml.
/// RimSort mantığı: version, activeMods, knownExpansions hepsini döndürür.
#[tauri::command]
async fn read_mods_config(path: String) -> Result<ModsConfig, String> {
    tokio::task::spawn_blocking(move || {
        parse_mods_config_xml(&path)
    })
    .await
    .map_err(|e| format!("Task join error: {}", e))?
}

/// Command to write ModsConfig.xml active mods atomically.
#[tauri::command]
async fn save_mods_config(path: String, config: ModsConfig) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        write_mods_config_atomic(&path, &config)
    })
    .await
    .map_err(|e| format!("Task join error: {}", e))?
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
#[tauri::command]
async fn launch_game(path: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        // IS-02: yalnız doğrulanmış RimWorld kurulum dizinindeki exe çalıştırılır.
        let exe = safe_path::launch_guard(&path)?;
        log_doctor::reports::archive();
        // Linux'ta Windows sürümü (Proton) doğrudan çalışmaz; Steam üzerinden başlatılır.
        let proton = cfg!(target_os = "linux") && exe.extension().is_some_and(|e| e.eq_ignore_ascii_case("exe"));
        let mut cmd = if proton {
            let mut cmd = child_env::command("xdg-open");
            cmd.arg("steam://rungameid/294100");
            cmd
        } else {
            let mut cmd = child_env::command(&exe);
            if let Some(dir) = exe.parent() {
                cmd.current_dir(dir);
            }
            cmd
        };
        cmd.spawn()
            .map_err(|e| format!("Oyun başlatılamadı: {}", e))?;
        Ok(())
    })
    .await
    .map_err(|e| format!("Task join error: {}", e))?
}

#[tauri::command]
async fn workshop_search(query: String, page: u32, section: String, sort: String) -> Result<Vec<WorkshopItem>, String> {
    workshop::search_workshop(&query, page, &section, &sort).await
}

#[tauri::command]
async fn workshop_details(id: String) -> Result<WorkshopDetails, String> {
    workshop::get_workshop_details(&id).await
}

#[tauri::command]
async fn workshop_resolve(package_id: String, name: String) -> Result<String, String> {
    workshop::resolve_workshop_id(&package_id, &name).await
}

#[tauri::command]
async fn translate_text(text: String, target: String) -> Result<String, String> {
    workshop::translate_text(&text, &target).await
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|_app, _args, _cwd| {}))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            self_update::cleanup();
            std::thread::spawn(steamcmd::clean_leftovers);
            std::thread::spawn(log_doctor::reports::archive);
            // RimSort Watchdog: ModsConfig.xml değişikliklerini izle
            // Config yolunu detect_rimworld_paths mantığıyla bul
            if let Some(config_path) = safe_path::mods_config_path() {
                if config_path.exists() {
                    let path_str = config_path.to_string_lossy().to_string();
                    let app_handle = app.handle().clone();
                    std::thread::spawn(move || {
                        if let Err(e) = start_mods_config_watcher(app_handle, path_str) {
                            eprintln!("ModsConfig.xml watcher başlatılamadı: {}", e);
                        }
                    });
                }
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            install_update,
            restart_app,
            game_version,
            cancel_download,
            mod_engine::replacements::mod_replacements,
            list_game_logs,
            analyze_game_log,
            scan_mods,
            scan_mods_from_path,
            sort_mods_rimworld,
            mod_engine::community_rules::load_community_rules,
            read_mods_config,
            save_mods_config,
            detect_rimworld_paths,
            read_text_file,
            write_text_file,
            steamcmd_resolve,
            steamcmd_setup,
            set_download_concurrency,
            steam_client_available,
            steam_native_status,
            steam_download_mod,
            download_mod,
            workshop_search,
            workshop_details,
            workshop_records::workshop_records,
            workshop_resolve,
            translate_text,
            launch_game,
            library::library_list,
            scenarios::scenario_list,
            scenarios::scenario_apply,
            scenarios::scenario_content,
            scenarios::scenario_copy,
            scenarios::scenario_delete,
            library::read_mod_list,
            library::export_text_file,
            library::library_sizes,
            library::library_import,
            library::library_export,
            library::library_delete,
            move_mod_to_rimworld,
            clear_mods_cache
        ])
        .build(tauri::generate_context!())
        .map(|app| {
            app.run(|_, event| {
                if let tauri::RunEvent::Exit = event {
                    steamcmd::stop_all();
                }
            });
        })
        .unwrap_or_else(|e| eprintln!("Uygulama başlatılamadı: {e}"));
}

/// SQLite mod önbelleğini siler; bir sonraki taramada yeniden oluşturulur.
#[tauri::command]
async fn clear_mods_cache(db_path: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        // IS-01: yalnız uygulama veri dizinindeki .db dosyası silinebilir.
        let path = safe_path::guarded_cache_delete(&db_path)?;
        if path.exists() {
            std::fs::remove_file(&path).map_err(|e| format!("Önbellek silinemedi: {}", e))?;
        }
        Ok(())
    })
    .await
    .map_err(|e| format!("Task join error: {}", e))?
}

/// SteamCMD eşzamanlı indirme sayısını ayarlar (1-100; varsayılan 3).
#[tauri::command]
fn set_download_concurrency(max: u32) {
    steamcmd::set_download_concurrency(max as usize);
}

/// SteamCMD durumunu çözer: ok / found_elsewhere (onarılabilir) / missing
#[tauri::command]
fn steamcmd_resolve(configured_path: String) -> steamcmd::ResolveResult {
    steamcmd::resolve_steamcmd(&configured_path)
}

/// SteamCMD'yi tek tıkla indirip kurar (yönetilen klasöre). Yolu döndürür.
#[tauri::command]
async fn steamcmd_setup(window: tauri::Window) -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        steamcmd::setup_steamcmd(&window).map(|p| p.to_string_lossy().into_owned())
    })
    .await
    .map_err(|e| format!("Task join error: {}", e))?
}

/// Steam client'ı şu an çalışıyor mu? (native indirme ön kontrolü)
#[tauri::command]
fn steam_client_available() -> bool {
    steamworks_dl::steam_running()
}

/// Steam durumu: client çalışıyor mu + hesapta RimWorld lisansı var mı?
#[tauri::command]
fn steam_native_status() -> steamworks_dl::NativeSteamStatus {
    steamworks_dl::native_steam_status()
}

/// Steam client üzerinden workshop indirme (kullanıcının açık oturumuyla).
#[tauri::command]
async fn steam_download_mod(window: tauri::Window, install_dir: String, mod_id: String) -> Result<(), String> {
    let id = mod_id.clone();
    let result = tokio::task::spawn_blocking(move || {
        steamworks_dl::download_mod(window, mod_id, install_dir)
    })
    .await
    .map_err(|e| format!("Task join error: {}", e))?;
    if result.is_ok() {
        workshop_records::note_installed(&id).await;
        invalidate_scan_cache();
    }
    result
}

#[tauri::command]
async fn download_mod(window: tauri::Window, steamcmd_path: String, install_dir: String, mod_id: String) -> Result<String, String> {
   if install_dir.trim().is_empty() {
       return Err("RimWorld Mods klasörü ayarlı değil (Ayarlar → Yol).".into());
   }
   let id = mod_id.clone();
   let result = tokio::task::spawn_blocking(move || {
       // Ayar bozuk/eksikse: yönetilen → cihazda tespit → otomatik kurulum
       let exe = steamcmd::ensure_steamcmd(&window, &steamcmd_path)?;
       let manager = SteamCmdManager::new(exe.to_string_lossy().into_owned());
       manager.download_mod(window, mod_id, install_dir)
   })
   .await
   .map_err(|e| format!("Task join error: {}", e))?;
   if result.is_ok() {
       workshop_records::note_installed(&id).await;
       invalidate_scan_cache();
   }
   result
}

#[tauri::command]
async fn scan_mods_from_path(path: String) -> Result<Vec<ModMetadata>, String> {
    tokio::task::spawn_blocking(move || {
        let mods_dir = std::path::Path::new(&path);
        if !mods_dir.exists() || !mods_dir.is_dir() {
            return Err(format!("Klasör bulunamadı: {}", path));
        }

        let mut mods = Vec::new();

        // Klasör içindeki her alt klasörü tara
        for entry in std::fs::read_dir(mods_dir).map_err(|e| format!("Klasör okunamadı: {}", e))? {
            let entry = entry.map_err(|e| format!("Giriş okunamadı: {}", e))?;
            let entry_path = entry.path();

            if !entry_path.is_dir() {
                continue;
            }

            // About.xml dosyasını kontrol et
            let about_xml = entry_path.join("About").join("About.xml");
            if !about_xml.exists() {
                let about_xml2 = entry_path.join("About.xml");
                if !about_xml2.exists() {
                    continue;
                }
            }

            // ModMetadata'i About.xml'den parse et - quick-xml kullan
            let xml_path = if about_xml.exists() { about_xml } else { entry_path.join("About.xml") };
            match parse_mod_about_xml_quick(&xml_path, &entry_path) {
                Ok(meta) => mods.push(meta),
                Err(e) => eprintln!("Mod parse hatası {}: {}", entry_path.display(), e),
            }
        }

        Ok(mods)
    })
    .await
    .map_err(|e| format!("Task join error: {}", e))?
}

/// Yardımcı: About.xml'den ModMetadata parse et (quick-xml ile)
fn parse_mod_about_xml_quick(xml_path: &std::path::Path, mod_dir: &std::path::Path) -> Result<ModMetadata, String> {
    use quick_xml::events::Event;
    use quick_xml::Reader;

    let content = std::fs::read_to_string(xml_path).map_err(|e| format!("Dosya okunamadı: {}", e))?;
    let mut reader = Reader::from_str(&content);

    let mut package_id = String::new();
    let mut name = String::new();
    let mut author = String::new();
    let mut version = String::new();
    let mut description = String::new();
    let mut url = String::new();
    let mut supported_versions: Vec<String> = Vec::new();
    let mut dependencies: Vec<String> = Vec::new();

    // Preview görselini About/ klasöründen veya mod kökünden bul
    let preview_path = {
        let candidates = [
            mod_dir.join("About").join("Preview.png"),
            mod_dir.join("About").join("preview.png"),
            mod_dir.join("About").join("Preview.jpg"),
            mod_dir.join("About").join("preview.jpg"),
            mod_dir.join("About").join("Preview.jpeg"),
            mod_dir.join("About").join("preview.jpeg"),
            mod_dir.join("Preview.png"),
            mod_dir.join("preview.png"),
        ];
        candidates
            .iter()
            .find(|p| p.exists())
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_default()
    };

    let mut current_tag = String::new();
    let mut in_supported_versions = false;
    let mut in_dependencies = false;
    let mut in_li = false;

    loop {
        match reader.read_event() {
            Ok(Event::Start(ref e)) => {
                let tag_name = String::from_utf8_lossy(e.name().as_ref()).to_string();
                match tag_name.as_str() {
                    "supportedVersions" => in_supported_versions = true,
                    "dependencies" | "modDependencies" => in_dependencies = true,
                    "li" => {
                        if in_dependencies {
                            in_li = true;
                        } else if in_supported_versions {
                            in_li = true;
                        }
                    }
                    _ => {
                        if !in_supported_versions && !in_dependencies {
                            current_tag = tag_name;
                        }
                    }
                }
            }
            Ok(Event::Text(ref e)) => {
                let text = e.unescape().unwrap_or_default().to_string();
                if in_li && in_supported_versions {
                    if !text.trim().is_empty() {
                        supported_versions.push(text.trim().to_string());
                    }
                } else if in_li && in_dependencies {
                    if !text.trim().is_empty() {
                        dependencies.push(text.trim().to_string());
                    }
                } else if !current_tag.is_empty() {
                    match current_tag.as_str() {
                        "packageId" => package_id = text,
                        "name" => name = text,
                        "author" => author = text,
                        "version" => version = text,
                        "description" => description = text,
                        "url" => url = text,
                        _ => {}
                    }
                }
            }
            Ok(Event::End(ref e)) => {
                let tag_name = String::from_utf8_lossy(e.name().as_ref()).to_string();
                match tag_name.as_str() {
                    "supportedVersions" => in_supported_versions = false,
                    "dependencies" | "modDependencies" => in_dependencies = false,
                    "li" => in_li = false,
                    _ => {
                        if !in_supported_versions && !in_dependencies {
                            current_tag.clear();
                        }
                    }
                }
            }
            Ok(Event::Eof) => break,
            Err(e) => return Err(format!("XML okuma hatası: {}", e)),
            _ => {}
        }
    }

    if package_id.is_empty() {
        // Klasör adını packageId olarak kullan
        let folder_name = mod_dir.file_name()
            .ok_or_else(|| "Geçersiz klasör adı".to_string())?
            .to_string_lossy()
            .to_string();
        return Ok(ModMetadata {
            package_id: folder_name,
            name: name.trim().to_string(),
            author: author.trim().to_string(),
            version: version.trim().to_string(),
            description: description.trim().to_string(),
            url: url.trim().to_string(),
            preview_path: preview_path.clone(),
            supported_versions,
            dependencies,
            dir_path: mod_dir.to_string_lossy().to_string(),
            is_dead: false,
            is_dlc: false,
            ..Default::default()
        });
    }

    Ok(ModMetadata {
        package_id: package_id.trim().to_string(),
        name: name.trim().to_string(),
        author: author.trim().to_string(),
        version: version.trim().to_string(),
        description: description.trim().to_string(),
        url: url.trim().to_string(),
        preview_path: preview_path.clone(),
        supported_versions,
        dependencies,
        dir_path: mod_dir.to_string_lossy().to_string(),
        is_dead: false,
        is_dlc: false,
        ..Default::default()
    })
}

#[tauri::command]
fn move_mod_to_rimworld(source_path: String, target_dir: String) -> Result<String, String> {
    let source = std::path::Path::new(&source_path);
    let target = std::path::Path::new(&target_dir);

    if !source.exists() {
        return Err(format!("Kaynak bulunamadı: {}", source_path));
    }

    let folder_name = source.file_name()
        .ok_or_else(|| "Geçersiz klasör adı".to_string())?;
    let destination = target.join(folder_name);

    // Hedefte zaten varsa çakışmayı bildir (sessizce üzerine yazma)
    if destination.exists() {
        return Err(format!(
            "Hedef zaten mevcut, üzerine yazılmadı: {}",
            destination.to_string_lossy()
        ));
    }

    // Taşı (Rename = aynı diskte taşıma)
    std::fs::rename(&source, &destination)
        .map_err(|e| format!("Taşıma başarısız: {}", e))?;

    Ok(destination.to_string_lossy().to_string())
}

