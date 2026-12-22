//! Steam client üzerinden (steamworks SDK) workshop indirme.
//!
//! Kullanıcının açık Steam oturumunu kullanır — uygulamamız hesap soramaz,
//! API key gerekmez, ekstra motor indirmesi yoktur (~310 KB SDK dll'i hariç).
//!
//! Akış: UGC::download_item → callback pump + progress polling →
//! Steam kütüphanesindeki klasörden Mods köküne KOPYALAMA
//! (taşımıyoruz; Steam'in kendi kaydı bozulmasın).

use std::path::Path;
#[cfg(not(target_os = "linux"))]
use std::path::PathBuf;
use std::time::{Duration, Instant};
use tauri::Emitter;
use steamworks::{Client, ItemState, PublishedFileId};

const APP_ID: u32 = 294100;

#[derive(serde::Serialize)]
pub struct NativeSteamStatus {
    pub running: bool,
    /// Steam hesabında/kütüphanesinde RimWorld (app 294100) var mı?
    pub rimworld: bool,
    pub available: bool,
}

/// steam.exe çalışıyor mu? (hızlı ön kontrol)
pub fn steam_running() -> bool {
    if cfg!(target_os = "linux") {
        return crate::child_env::command("pgrep")
            .args(["-x", "steam"])
            .output()
            .is_ok_and(|o| o.status.success());
    }
    let out = std::process::Command::new("tasklist")
        .args(["/FI", "IMAGENAME eq steam.exe", "/NH"])
        .output();
    match out {
        Ok(o) => {
            let s = String::from_utf8_lossy(&o.stdout).to_lowercase();
            s.contains("steam.exe")
        }
        Err(_) => false,
    }
}

/// Kayıt defterinden tek bir string değer okur (`reg query /v`).
#[cfg(target_os = "windows")]
fn registry_string_value(key: &str, value_name: &str) -> Option<String> {
    let out = std::process::Command::new("reg")
        .args(["query", key, "/v", value_name])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    for line in text.lines() {
        let trimmed = line.trim();
        let type_pos = match trimmed.find("REG_") {
            Some(pos) => pos,
            None => continue,
        };
        let name = trimmed[..type_pos].trim();
        if !name.eq_ignore_ascii_case(value_name) {
            continue;
        }
        let rest = trimmed[type_pos..].trim_start();
        let value_type = rest.split_whitespace().next().unwrap_or("");
        if value_type != "REG_SZ" && value_type != "REG_EXPAND_SZ" {
            continue;
        }
        let value = rest[value_type.len()..].trim();
        if !value.is_empty() {
            return Some(value.to_string());
        }
    }
    None
}

/// Steam kök klasörleri: registry `SteamPath` + standart kurulum dizinleri.
#[cfg(not(target_os = "linux"))]
fn steam_root_candidates() -> Vec<PathBuf> {
    #[allow(unused_mut)]
    let mut roots: Vec<PathBuf> = Vec::new();

    #[cfg(target_os = "windows")]
    {
        if let Some(path) = registry_string_value(r"HKCU\Software\Valve\Steam", "SteamPath") {
            roots.push(PathBuf::from(path));
        }
        if let Some(pf86) = std::env::var_os("ProgramFiles(x86)") {
            roots.push(Path::new(&pf86).join("Steam"));
        }
        if let Some(pf) = std::env::var_os("ProgramFiles") {
            roots.push(Path::new(&pf).join("Steam"));
        }
    }

    roots
}

/// `libraryfolders.vdf` içindeki `"path"` satırlarının değerlerini çıkarır.
#[cfg(not(target_os = "linux"))]
fn parse_library_paths(text: &str) -> Vec<PathBuf> {
    let mut paths = Vec::new();
    for line in text.lines() {
        let trimmed = line.trim_start();
        let rest = match trimmed.strip_prefix("\"path\"") {
            Some(rest) => rest.trim_start(),
            None => continue,
        };
        let rest = match rest.strip_prefix('"') {
            Some(rest) => rest,
            None => continue,
        };
        let end = match rest.find('"') {
            Some(end) => end,
            None => continue,
        };
        // VDF kaçışı: dizin ayırıcısı "\\" olarak yazılır.
        let raw = rest[..end].replace("\\\\", "\\");
        if !raw.trim().is_empty() {
            paths.push(PathBuf::from(raw));
        }
    }
    paths
}

/// Kütüphane adayları: kökte `steamapps\libraryfolders.vdf` varsa onun
/// `"path"` satırlarındaki dizinler, yoksa kökün kendisi.
#[cfg(not(target_os = "linux"))]
fn steam_library_candidates() -> Vec<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    for root in steam_root_candidates() {
        let vdf = root.join("steamapps").join("libraryfolders.vdf");
        let mut from_vdf: Vec<PathBuf> = Vec::new();
        if let Ok(text) = std::fs::read_to_string(&vdf) {
            from_vdf = parse_library_paths(&text);
        }
        if from_vdf.is_empty() {
            candidates.push(root);
        } else {
            candidates.extend(from_vdf);
        }
    }
    candidates
}

/// Steam hesabında/kütüphanesinde RimWorld (app 294100) var mı?
///
/// `steamapps\appmanifest_294100.acf` varlığına bakar. Hata/erişim
/// durumunda `false` döner (istemci indirme yolu kullanılamaz sayılır).
pub fn rimworld_in_steam_library() -> bool {
    let manifest = format!("appmanifest_{APP_ID}.acf");
    #[cfg(target_os = "linux")]
    let libraries = crate::path_detect::steam_library_roots();
    #[cfg(not(target_os = "linux"))]
    let libraries = steam_library_candidates();
    libraries
        .iter()
        .any(|candidate| candidate.join("steamapps").join(&manifest).is_file())
}

/// Steam client durumu + hesapta RimWorld lisansı.
pub fn native_steam_status() -> NativeSteamStatus {
    let running = steam_running();
    let rimworld = rimworld_in_steam_library();
    NativeSteamStatus {
        running,
        rimworld,
        available: running && rimworld,
    }
}

/// SteamAPI, app id'yi exe yanındaki steam_appid.txt'ten okur.
/// Linux'ta gerekmez: `init_app` kimliği ortam değişkeniyle verir ve AppImage salt okunurdur.
fn ensure_appid_file() -> Result<(), String> {
    if cfg!(target_os = "linux") {
        return Ok(());
    }
    let exe = std::env::current_exe().map_err(|e| format!("Exe yolu okunamadı: {e}"))?;
    let dir = exe.parent().ok_or_else(|| "Exe klasörü bulunamadı".to_string())?;
    let f = dir.join("steam_appid.txt");
    if !f.exists() {
        std::fs::write(&f, APP_ID.to_string())
            .map_err(|e| format!("steam_appid.txt yazılamadı: {e}"))?;
    }
    Ok(())
}

pub fn download_mod(window: tauri::Window, mod_id: String, install_dir: String) -> Result<(), String> {
    if install_dir.trim().is_empty() {
        return Err("RimWorld Mods klasörü ayarlı değil (Ayarlar → Yol).".into());
    }
    // IS-09: kimlik yalnız sayı olabilir (klasör adı ve Steam kimliği olarak kullanılıyor).
    let mod_id = crate::steamcmd::normalize_mod_id(&mod_id)?;
    // IS-03: SteamCMD indirmesiyle aynı anda çalışıp aynı hedefi ezmesin.
    let _guard = crate::steamcmd::try_download_guard()?;
    ensure_appid_file()?;

    let emit = |progress: f32, message: &str| {
        let _ = window.emit(
            "steamcmd-progress",
            crate::steamcmd::ProgressPayload {
                progress,
                speed: String::new(),
                message: message.to_string(),
                mod_id: mod_id.clone(),
            },
        );
    };

    emit(0.0, "Steam'e bağlanılıyor...");
    let client = Client::init_app(APP_ID).map_err(|e| {
        format!(
            "Steam bağlantısı kurulamadı ({e:?}). Steam açık ve giriş yapılmış olmalı."
        )
    })?;

    let id_num: u64 = mod_id.parse().map_err(|_| format!("Geçersiz mod ID: {mod_id}"))?;
    let id = PublishedFileId(id_num);

    emit(1.0, "Öğe kontrol ediliyor...");

    // Zaten Steam'de kuruluysa doğrudan kopyala (yeniden indirmeden).
    // Steam'deki kopya eskiyse önce indirilir, yoksa eski içerik yeni sanılırdı.
    let ready = || {
        let state = client.ugc().item_state(id);
        state.contains(ItemState::INSTALLED) && !state.intersects(ItemState::NEEDS_UPDATE | ItemState::DOWNLOADING | ItemState::DOWNLOAD_PENDING)
    };
    if let Some(info) = client.ugc().item_install_info(id).filter(|_| ready()) {
        emit(96.0, "Steam'de kurulu — Mods klasörüne kopyalanıyor...");
        copy_from_steam(Path::new(&info.folder), &install_dir, &mod_id)?;
        emit(100.0, "Tamamlandı");
        return Ok(());
    }

    if !client.ugc().download_item(id, true) {
        return Err("İndirme başlatılamadı (öğe mevcut değil veya erişilemiyor).".into());
    }
    emit(3.0, "İndirme başladı...");

    let start = Instant::now();
    loop {
        // Callback pump — steamworks bunu düzenli çağırmayı bekler.
        client.run_callbacks();

        if let Some(info) = client.ugc().item_download_info(id) {
            let (done, total) = info;
            if total > 0 {
                let pct = ((done as f32 / total as f32) * 95.0).clamp(3.0, 95.0);
                let mbs = done as f32 / 1_048_576.0;
                let tot = total as f32 / 1_048_576.0;
                emit(pct, &format!("İndiriliyor {mbs:.1}/{tot:.1} MB"));
            }
        }

        if let Some(info) = client.ugc().item_install_info(id).filter(|_| ready()) {
            emit(97.0, "Mods klasörüne kopyalanıyor...");
            copy_from_steam(Path::new(&info.folder), &install_dir, &mod_id)?;
            emit(100.0, "Tamamlandı");
            return Ok(());
        }

        if start.elapsed() > Duration::from_secs(60 * 30) {
            return Err("İndirme zaman aşımına uğradı (30 dk).".into());
        }

        std::thread::sleep(Duration::from_millis(250));
    }
}

/// Steam kütüphanesindeki kurulu klasörden Mods'a kopyalar (Steam kaydını bozmadan).
/// IS-03: kopya önce `<target>.new` staging'ine alınır; doğrulanınca `.old` takasıyla
/// yerine konur, hata halinde eski mod klasörü bozulmadan kalır.
fn copy_from_steam(folder: &Path, install_dir: &str, mod_id: &str) -> Result<(), String> {
    if !folder.is_dir() {
        return Err(format!("Steam kurulum klasörü bulunamadı: {}", folder.display()));
    }
    crate::steamcmd::install_directory_staged(folder, install_dir, mod_id, false)
}