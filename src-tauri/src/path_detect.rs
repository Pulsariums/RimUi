//! RimWorld kurulum yolu tespiti.
//!
//! Kaynak önceliği: Steam -> Epic -> GOG -> Heroic -> Uninstall kayıt defteri -> sınırlı tarama.
//! Her kaynak hata durumunda `Option`/boş liste döner, sessizce atlanır; panik yoktur.

use std::path::{Path, PathBuf};

use crate::DetectedPaths;

// ---------------------------------------------------------------------------
// Küçük yardımcılar
// ---------------------------------------------------------------------------

/// Aday yol dizinse `Some(String)` olarak döndürür.
fn detected_dir(path: PathBuf) -> Option<String> {
    if path.is_dir() {
        Some(path.to_string_lossy().into_owned())
    } else {
        None
    }
}

/// Büyük/küçük harf duyarsız "içerir" kontrolü.
fn contains_ci(haystack: &str, needle: &str) -> bool {
    haystack.to_lowercase().contains(&needle.to_lowercase())
}

/// UTF-8 JSON dosyasını okur; BOM varsa temizler. Hata sessizce `None` olur.
fn read_json_file(path: &Path) -> Option<serde_json::Value> {
    let text = std::fs::read_to_string(path).ok()?;
    let text = text.trim_start_matches('\u{feff}');
    serde_json::from_str(text).ok()
}

/// Yol karşılaştırma anahtarı (Windows'ta büyük/küçük harf ve ayraç duyarsız).
fn path_key(path: &Path) -> String {
    let raw = path.to_string_lossy();
    #[cfg(target_os = "windows")]
    {
        let mut key = raw.replace('/', "\\").to_lowercase();
        while key.len() > 3 && key.ends_with('\\') {
            key.pop();
        }
        key
    }
    #[cfg(not(target_os = "windows"))]
    {
        let mut key = raw.into_owned();
        while key.len() > 1 && key.ends_with('/') {
            key.pop();
        }
        key
    }
}

/// Tekrarlanan yolları (Windows'ta harf/ayraç duyarsız) ayıklar; sıra korunur.
fn dedupe_paths(paths: Vec<PathBuf>) -> Vec<PathBuf> {
    let mut seen: Vec<String> = Vec::new();
    let mut out: Vec<PathBuf> = Vec::new();
    for path in paths {
        let key = path_key(&path);
        if seen.contains(&key) {
            continue;
        }
        seen.push(key);
        out.push(path);
    }
    out
}

/// Bir klasörün doğrudan alt klasörlerinden adı verilenle (harf duyarsız) eşleşenleri döndürür.
fn find_child_dirs_ci(root: &Path, name: &str) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let Ok(read_dir) = std::fs::read_dir(root) else {
        return out;
    };
    for entry in read_dir.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        if entry.file_name().to_string_lossy().eq_ignore_ascii_case(name) {
            out.push(path);
        }
    }
    out
}

// ---------------------------------------------------------------------------
// Kayıt defteri (yalnız Windows)
// ---------------------------------------------------------------------------

/// `reg query` çıktısındaki tek bir değer satırı.
#[cfg(target_os = "windows")]
struct RegEntry {
    key: String,
    name: String,
    value: String,
}

/// `reg query` çıktısını (anahtar + değer satırları) ayrıştırır.
#[cfg(target_os = "windows")]
fn parse_reg_output(text: &str) -> Vec<RegEntry> {
    let mut entries = Vec::new();
    let mut current_key = String::new();
    for raw in text.lines() {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        // Anahtar satırları girintisizdir; değer satırları girintilidir.
        if !raw.starts_with(' ') && !raw.starts_with('\t') {
            current_key = trimmed.to_string();
            continue;
        }
        let Some(type_pos) = trimmed.find("REG_") else {
            continue;
        };
        let name = trimmed[..type_pos].trim();
        let rest = trimmed[type_pos..].trim_start();
        let Some(value_type) = rest.split_whitespace().next() else {
            continue;
        };
        if value_type != "REG_SZ" && value_type != "REG_EXPAND_SZ" {
            continue;
        }
        let value = rest[value_type.len()..].trim();
        if name.is_empty() {
            continue;
        }
        entries.push(RegEntry {
            key: current_key.clone(),
            name: name.to_string(),
            value: value.to_string(),
        });
    }
    entries
}

/// `reg query <key> /s` çalıştırır; hata/anahtar yoksa boş liste.
#[cfg(target_os = "windows")]
fn reg_query_recursive(key: &str) -> Vec<RegEntry> {
    let out = match std::process::Command::new("reg")
        .args(["query", key, "/s"])
        .output()
    {
        Ok(out) if out.status.success() => out,
        _ => return Vec::new(),
    };
    parse_reg_output(&String::from_utf8_lossy(&out.stdout))
}

/// Windows kayıt defterinden tek bir string değer okur (`reg query /v`).
#[cfg(target_os = "windows")]
fn registry_string_value(key: &str, value_name: &str) -> Option<String> {
    let out = std::process::Command::new("reg")
        .args(["query", key, "/v", value_name])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    parse_reg_output(&String::from_utf8_lossy(&out.stdout))
        .into_iter()
        .find(|entry| {
            entry.name.eq_ignore_ascii_case(value_name) && !entry.value.trim().is_empty()
        })
        .map(|entry| entry.value)
}

/// Kayıt defteri alt anahtarlarında `name_field` "RimWorld" içeren kayıtların
/// `location_field` değerlerini toplar (GOG ve Uninstall için ortak).
#[cfg(target_os = "windows")]
fn registry_install_candidates(keys: &[&str], name_field: &str, location_field: &str) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    for key in keys {
        // Alt anahtar -> (ad, kurulum yeri); kayıt defteri sırasını korumak için Vec.
        let mut groups: Vec<(String, Option<String>, Option<String>)> = Vec::new();
        for entry in reg_query_recursive(key) {
            let index = match groups.iter().position(|(group_key, _, _)| *group_key == entry.key) {
                Some(index) => index,
                None => {
                    groups.push((entry.key.clone(), None, None));
                    groups.len() - 1
                }
            };
            if entry.name.eq_ignore_ascii_case(name_field) {
                groups[index].1 = Some(entry.value);
            } else if entry.name.eq_ignore_ascii_case(location_field) {
                groups[index].2 = Some(entry.value);
            }
        }
        for (_, name, location) in groups {
            if let (Some(name), Some(location)) = (name, location) {
                if contains_ci(&name, "rimworld") && !location.trim().is_empty() {
                    candidates.push(PathBuf::from(location));
                }
            }
        }
    }
    candidates
}

// ---------------------------------------------------------------------------
// Steam
// ---------------------------------------------------------------------------

/// Satırdaki çift tırnaklı parçaları döndürür (VDF ayrıştırma).
fn quoted_tokens(line: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut in_quote = false;
    for ch in line.chars() {
        if ch == '"' {
            if in_quote {
                tokens.push(std::mem::take(&mut current));
            }
            in_quote = !in_quote;
        } else if in_quote {
            current.push(ch);
        }
    }
    tokens
}

/// VDF kaçışlarını çözer (`\\` -> `\`).
fn unescape_vdf(raw: &str) -> String {
    raw.replace("\\\\", "\\")
}

/// `libraryfolders.vdf` içeriğinden kütüphane yollarını çıkarır.
/// Hem yeni (`"path"`) hem eski (`"1" "D:\\SteamLibrary"`) biçimi destekler.
fn parse_vdf_paths(text: &str) -> Vec<PathBuf> {
    let mut paths = Vec::new();
    for line in text.lines() {
        let line = line.trim();
        if !line.starts_with('"') {
            continue;
        }
        let tokens = quoted_tokens(line);
        if tokens.len() < 2 {
            continue;
        }
        let is_path_key = tokens[0].eq_ignore_ascii_case("path");
        let is_legacy_index = !tokens[0].is_empty()
            && tokens[0].len() <= 3
            && tokens[0].chars().all(|ch| ch.is_ascii_digit());
        if !is_path_key && !is_legacy_index {
            continue;
        }
        let raw = unescape_vdf(&tokens[1]);
        if raw.is_empty() {
            continue;
        }
        // Yalnız mutlak yollar: sürücü harfi (Windows) veya `/` (Linux).
        let looks_absolute = raw.contains(':') || raw.starts_with('/');
        if looks_absolute {
            paths.push(PathBuf::from(raw));
        }
    }
    paths
}

/// Bir Steam kökünün `steamapps/libraryfolders.vdf` dosyasındaki kütüphaneler.
fn library_folders_from_root(root: &Path) -> Vec<PathBuf> {
    let vdf = root.join("steamapps").join("libraryfolders.vdf");
    let Ok(text) = std::fs::read_to_string(&vdf) else {
        return Vec::new();
    };
    parse_vdf_paths(&text)
}

/// Steam kök klasörlerini (kütüphane kökleri) toplar.
pub(crate) fn steam_library_roots() -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();

    #[cfg(target_os = "windows")]
    {
        for (key, value_name) in [
            (r"HKCU\Software\Valve\Steam", "SteamPath"),
            (r"HKLM\SOFTWARE\WOW6432Node\Valve\Steam", "InstallPath"),
        ] {
            if let Some(path) = registry_string_value(key, value_name) {
                roots.push(PathBuf::from(path));
            }
        }
        // Sabit yollar yedek olarak korunur.
        for candidate in [
            r"C:\Program Files (x86)\Steam",
            r"C:\Program Files\Steam",
            r"D:\Steam",
            r"D:\SteamLibrary",
            r"E:\SteamLibrary",
        ] {
            roots.push(PathBuf::from(candidate));
        }
        if let Some(local_app_data) = std::env::var_os("LOCALAPPDATA") {
            roots.push(Path::new(&local_app_data).join("Steam"));
        }
    }

    #[cfg(target_os = "linux")]
    {
        if let Some(home) = std::env::var_os("HOME") {
            let home = Path::new(&home);
            roots.push(home.join(".steam").join("steam"));
            roots.push(home.join(".local").join("share").join("Steam"));
            roots.push(
                home.join(".var")
                    .join("app")
                    .join("com.valvesoftware.Steam")
                    .join(".local")
                    .join("share")
                    .join("Steam"),
            );
            roots.push(
                home.join("snap")
                    .join("steam")
                    .join("common")
                    .join(".local")
                    .join("share")
                    .join("Steam"),
            );
        }
    }

    // libraryfolders.vdf'teki tüm "path" satırlarını ekle. Keşfedilen köklerin
    // kendi VDF'leri de taranır; döngü sınırlıdır ve tekrarlar ayıklanır.
    let mut index = 0;
    while index < roots.len() && index < 64 {
        let root = roots[index].clone();
        index += 1;
        for library in library_folders_from_root(&root) {
            if !roots.iter().any(|existing| path_key(existing) == path_key(&library)) {
                roots.push(library);
            }
        }
    }

    dedupe_paths(roots)
}

/// Steam atölye içeriği adayları (AppID 294100).
fn rimworld_workshop_candidates(roots: &[PathBuf]) -> Vec<PathBuf> {
    roots
        .iter()
        .map(|root| {
            root.join("steamapps")
                .join("workshop")
                .join("content")
                .join("294100")
        })
        .collect()
}

// ---------------------------------------------------------------------------
// Epic (yalnız Windows)
// ---------------------------------------------------------------------------

/// Epic manifest klasörleri.
#[cfg(target_os = "windows")]
fn epic_manifest_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(program_data) = std::env::var_os("PROGRAMDATA") {
        dirs.push(
            Path::new(&program_data)
                .join("Epic")
                .join("EpicGamesLauncher")
                .join("Data")
                .join("Manifests"),
        );
    }
    dirs.push(PathBuf::from(
        r"C:\ProgramData\Epic\EpicGamesLauncher\Data\Manifests",
    ));
    dedupe_paths(dirs)
}

/// Epic manifestlerinde `DisplayName` "RimWorld" içeren kayıtların `InstallLocation` değerleri.
#[cfg(target_os = "windows")]
fn epic_game_candidates() -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    for dir in epic_manifest_dirs() {
        let Ok(read_dir) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in read_dir.flatten() {
            let path = entry.path();
            let is_item = path
                .extension()
                .and_then(|ext| ext.to_str())
                .map(|ext| ext.eq_ignore_ascii_case("item"))
                .unwrap_or(false);
            if !is_item {
                continue;
            }
            let Some(manifest) = read_json_file(&path) else {
                continue;
            };
            let display_name = manifest
                .get("DisplayName")
                .and_then(|value| value.as_str())
                .unwrap_or("");
            if !contains_ci(display_name, "rimworld") {
                continue;
            }
            if let Some(location) = manifest.get("InstallLocation").and_then(|value| value.as_str()) {
                if !location.trim().is_empty() {
                    candidates.push(PathBuf::from(location));
                }
            }
        }
    }
    candidates
}

// ---------------------------------------------------------------------------
// GOG (yalnız Windows)
// ---------------------------------------------------------------------------

/// GOG kayıt defteri + sabit GOG yolları.
#[cfg(target_os = "windows")]
fn gog_game_candidates() -> Vec<PathBuf> {
    let mut candidates = registry_install_candidates(
        &[
            r"HKLM\SOFTWARE\WOW6432Node\GOG.com\Games",
            r"HKLM\SOFTWARE\GOG.com\Games",
        ],
        "gameName",
        "path",
    );
    candidates.push(PathBuf::from(r"C:\GOG Games\RimWorld"));
    if let Some(program_files_x86) = std::env::var_os("ProgramFiles(x86)") {
        candidates.push(
            Path::new(&program_files_x86)
                .join("GOG Galaxy")
                .join("Games")
                .join("RimWorld"),
        );
    }
    if let Some(program_files) = std::env::var_os("ProgramFiles") {
        candidates.push(
            Path::new(&program_files)
                .join("GOG Galaxy")
                .join("Games")
                .join("RimWorld"),
        );
    }
    candidates
}

// ---------------------------------------------------------------------------
// Heroic
// ---------------------------------------------------------------------------

/// Heroic veri klasörleri (config.json ve store dosyalarının bulunduğu yer).
fn heroic_data_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    #[cfg(target_os = "windows")]
    {
        if let Some(app_data) = std::env::var_os("APPDATA") {
            dirs.push(Path::new(&app_data).join("heroic"));
        }
    }
    #[cfg(target_os = "linux")]
    {
        if let Some(xdg_config) = std::env::var_os("XDG_CONFIG_HOME") {
            dirs.push(Path::new(&xdg_config).join("heroic"));
        }
        if let Some(home) = std::env::var_os("HOME") {
            dirs.push(Path::new(&home).join(".config").join("heroic"));
        }
    }
    dedupe_paths(dirs)
}

/// Heroic `config.json` içinden kurulum kökünü okur.
/// Önce `defaultSettings.defaultInstallPath`, yoksa üst düzey `defaultInstallPath`.
fn heroic_install_root(data_dir: &Path) -> Option<PathBuf> {
    let config = read_json_file(&data_dir.join("config.json"))?;
    let root = config
        .pointer("/defaultSettings/defaultInstallPath")
        .and_then(|value| value.as_str())
        .or_else(|| config.get("defaultInstallPath").and_then(|value| value.as_str()))?;
    if root.trim().is_empty() {
        None
    } else {
        Some(PathBuf::from(root))
    }
}

/// JSON ağacında `title` "RimWorld" içeren nesnelerin `install_path` değerlerini toplar
/// (legendary ve gog_store `installed.json` şeması).
fn collect_title_install_paths(value: &serde_json::Value, out: &mut Vec<PathBuf>) {
    match value {
        serde_json::Value::Object(map) => {
            let title = map.get("title").and_then(|value| value.as_str());
            let install_path = map.get("install_path").and_then(|value| value.as_str());
            if let (Some(title), Some(install_path)) = (title, install_path) {
                if contains_ci(title, "rimworld") && !install_path.trim().is_empty() {
                    out.push(PathBuf::from(install_path));
                }
            }
            for child in map.values() {
                collect_title_install_paths(child, out);
            }
        }
        serde_json::Value::Array(items) => {
            for item in items {
                collect_title_install_paths(item, out);
            }
        }
        _ => {}
    }
}

/// Heroic'in varsayılan oyun kökleri (config okunamazsa yedek).
fn heroic_fallback_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    #[cfg(target_os = "windows")]
    {
        if let Some(profile) = std::env::var_os("USERPROFILE") {
            roots.push(Path::new(&profile).join("Games").join("Heroic"));
        }
    }
    #[cfg(target_os = "linux")]
    {
        if let Some(home) = std::env::var_os("HOME") {
            roots.push(Path::new(&home).join("Games").join("Heroic"));
        }
    }
    roots
}

/// Heroic kurulum adayları: config kökü + legendary/gog_store kayıtları.
fn heroic_game_candidates() -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    for data_dir in heroic_data_dirs() {
        if let Some(root) = heroic_install_root(&data_dir) {
            candidates.push(root.join("RimWorld"));
            candidates.extend(find_child_dirs_ci(&root, "RimWorld"));
        }
        if let Some(installed) =
            read_json_file(&data_dir.join("legendaryConfig").join("legendary").join("installed.json"))
        {
            collect_title_install_paths(&installed, &mut candidates);
        }
        if let Some(installed) = read_json_file(&data_dir.join("gog_store").join("installed.json")) {
            collect_title_install_paths(&installed, &mut candidates);
        }
    }
    for root in heroic_fallback_roots() {
        candidates.extend(find_child_dirs_ci(&root, "RimWorld"));
    }
    candidates
}

// ---------------------------------------------------------------------------
// Uninstall kayıt defteri (yalnız Windows)
// ---------------------------------------------------------------------------

/// `DisplayName` "RimWorld" olan Uninstall kayıtlarının `InstallLocation` değerleri.
#[cfg(target_os = "windows")]
fn uninstall_game_candidates() -> Vec<PathBuf> {
    registry_install_candidates(
        &[
            r"HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall",
            r"HKLM\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall",
            r"HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall",
        ],
        "DisplayName",
        "InstallLocation",
    )
}

// ---------------------------------------------------------------------------
// Sınırlı tarama (en fazla 2 seviye, tam disk taraması yok)
// ---------------------------------------------------------------------------

/// Sınırlı taramanın başlayacağı kökler.
fn scan_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    #[cfg(target_os = "windows")]
    {
        for candidate in [
            r"C:\Program Files",
            r"C:\Program Files (x86)",
            r"C:\Games",
            r"D:\Games",
        ] {
            roots.push(PathBuf::from(candidate));
        }
        if let Some(profile) = std::env::var_os("USERPROFILE") {
            let profile = Path::new(&profile);
            roots.push(profile.join("Games"));
            roots.push(profile.join("Games").join("Heroic"));
        }
        if let Some(program_files) = std::env::var_os("ProgramFiles") {
            roots.push(PathBuf::from(program_files));
        }
        if let Some(program_files_x86) = std::env::var_os("ProgramFiles(x86)") {
            roots.push(PathBuf::from(program_files_x86));
        }
    }
    #[cfg(target_os = "linux")]
    {
        if let Some(home) = std::env::var_os("HOME") {
            let home = Path::new(&home);
            roots.push(home.join("Games"));
            roots.push(home.join("Games").join("Heroic"));
        }
    }
    dedupe_paths(roots)
}

/// `root` altında en fazla `depth` seviye derinlikte `RimWorld` klasörlerini bulur.
fn find_rimworld_dirs_below(root: &Path, depth: u8) -> Vec<PathBuf> {
    let mut out = Vec::new();
    if depth == 0 || !root.is_dir() {
        return out;
    }
    let Ok(read_dir) = std::fs::read_dir(root) else {
        return out;
    };
    for entry in read_dir.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let name = entry.file_name();
        if name.to_string_lossy().eq_ignore_ascii_case("RimWorld") {
            out.push(path);
        } else if depth > 1 {
            out.extend(find_rimworld_dirs_below(&path, depth - 1));
        }
    }
    out
}

/// Sınırlı tarama adayları.
fn scan_game_candidates() -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    for root in scan_roots() {
        candidates.extend(find_rimworld_dirs_below(&root, 2));
    }
    dedupe_paths(candidates)
}

// ---------------------------------------------------------------------------
// Aday doğrulama ve birleştirme
// ---------------------------------------------------------------------------

/// Oyun dosyaları, bu sistemde öncelikli olan başta.
const GAME_EXES: [&str; 3] = if cfg!(target_os = "linux") {
    ["RimWorldLinux", "RimWorldWin64.exe", "RimWorldWin.exe"]
} else {
    ["RimWorldWin64.exe", "RimWorldWin.exe", "RimWorldLinux"]
};

/// Klasör geçerli bir RimWorld kurulumu mu? (`Mods` alt klasörü veya oyun çalıştırılabilir dosyası)
fn is_game_dir(dir: &Path) -> bool {
    if !dir.is_dir() {
        return false;
    }
    if dir.join("Mods").is_dir() {
        return true;
    }
    GAME_EXES
        .iter()
        .any(|name| dir.join(name).is_file())
}

/// Kurulum klasöründeki çalıştırılabilir dosya.
fn find_game_exe(game_dir: &Path) -> Option<PathBuf> {
    GAME_EXES
        .iter()
        .map(|name| game_dir.join(name))
        .find(|path| path.is_file())
}

/// Öncelik sırasıyla tüm oyun klasörü adayları.
fn rimworld_game_candidates(steam_roots: &[PathBuf]) -> Vec<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();

    // 1. Steam
    for root in steam_roots {
        candidates.push(root.join("steamapps").join("common").join("RimWorld"));
    }

    // 2. Epic
    #[cfg(target_os = "windows")]
    {
        candidates.extend(epic_game_candidates());
    }

    // 3. GOG
    #[cfg(target_os = "windows")]
    {
        candidates.extend(gog_game_candidates());
    }
    #[cfg(target_os = "linux")]
    {
        if let Some(home) = std::env::var_os("HOME") {
            candidates.push(Path::new(&home).join("GOG Games").join("RimWorld").join("game"));
            candidates.push(Path::new(&home).join("GOG Games").join("RimWorld"));
        }
    }

    // 4. Heroic
    candidates.extend(heroic_game_candidates());

    // 5. Uninstall kayıt defteri
    #[cfg(target_os = "windows")]
    {
        candidates.extend(uninstall_game_candidates());
    }

    // 6. Sınırlı tarama
    candidates.extend(scan_game_candidates());

    dedupe_paths(candidates)
}

/// ModsConfig.xml adayları: standart kullanıcı profili, Proton prefixleri ve Linux XDG yolu.
fn mods_config_candidates(steam_roots: &[PathBuf]) -> Vec<PathBuf> {
    let mut candidates = Vec::new();

    #[cfg(target_os = "windows")]
    {
        if let Some(user_profile) = std::env::var_os("USERPROFILE") {
            candidates.push(
                Path::new(&user_profile)
                    .join("AppData")
                    .join("LocalLow")
                    .join("Ludeon Studios")
                    .join("RimWorld by Ludeon Studios")
                    .join("Config")
                    .join("ModsConfig.xml"),
            );
        }
    }

    #[cfg(target_os = "linux")]
    {
        if let Some(home) = std::env::var_os("HOME") {
            candidates.push(
                Path::new(&home)
                    .join(".config")
                    .join("unity3d")
                    .join("Ludeon Studios")
                    .join("RimWorld by Ludeon Studios")
                    .join("Config")
                    .join("ModsConfig.xml"),
            );
        }
    }

    // Steam Proton prefixi (AppID 294100).
    for root in steam_roots {
        candidates.push(
            root.join("steamapps")
                .join("compatdata")
                .join("294100")
                .join("pfx")
                .join("drive_c")
                .join("users")
                .join("steamuser")
                .join("AppData")
                .join("LocalLow")
                .join("Ludeon Studios")
                .join("RimWorld by Ludeon Studios")
                .join("Config")
                .join("ModsConfig.xml"),
        );
    }

    candidates
}

/// Eski kodda korunan sabit Mods yedekleri (game_path tespiti başarısızsa).
fn legacy_mods_candidates() -> Vec<PathBuf> {
    #[allow(unused_mut)]
    let mut candidates = Vec::new();
    #[cfg(target_os = "windows")]
    {
        for candidate in [
            r"C:\Program Files (x86)\Steam\steamapps\common\RimWorld\Mods",
            r"C:\Program Files\Steam\steamapps\common\RimWorld\Mods",
            r"D:\SteamLibrary\steamapps\common\RimWorld\Mods",
            r"E:\SteamLibrary\steamapps\common\RimWorld\Mods",
            r"F:\SteamLibrary\steamapps\common\RimWorld\Mods",
        ] {
            candidates.push(PathBuf::from(candidate));
        }
    }
    candidates
}

/// steamcmd yolunu mevcut `resolve_steamcmd` mantığıyla, Linux'ta bilinen yollarla çözer.
fn detect_steamcmd_path() -> Option<String> {
    if let Some(path) = crate::steamcmd::resolve_steamcmd("").path {
        return Some(path);
    }
    #[cfg(target_os = "linux")]
    {
        let mut candidates = vec![
            PathBuf::from("/usr/bin/steamcmd"),
            PathBuf::from("/usr/games/steamcmd"),
        ];
        if let Some(home) = std::env::var_os("HOME") {
            candidates.push(
                Path::new(&home)
                    .join(".steam")
                    .join("steamcmd")
                    .join("steamcmd.sh"),
            );
        }
        return candidates
            .into_iter()
            .find(|path| path.is_file())
            .map(|path| path.to_string_lossy().into_owned());
    }
    #[cfg(not(target_os = "linux"))]
    {
        None
    }
}

/// RimWorld kurulum yollarını tespit eder.
///
/// `game_path` için ilk geçerli aday kazanır; `config_path`, `workshop_path` ve
/// `steamcmd_path` bağımsız olarak doldurulur.
pub fn detect_rimworld_paths() -> DetectedPaths {
    let steam_roots = steam_library_roots();

    let mut detected = DetectedPaths {
        mods_path: None,
        config_path: None,
        executable_path: None,
        game_path: None,
        exe_path: None,
        workshop_path: None,
        steamcmd_path: None,
    };

    // Atölye içeriği (bağımsız).
    for workshop in rimworld_workshop_candidates(&steam_roots) {
        if let Some(found) = detected_dir(workshop) {
            detected.workshop_path = Some(found);
            break;
        }
    }

    // Oyun klasörü: öncelik sırasıyla ilk geçerli aday.
    for candidate in rimworld_game_candidates(&steam_roots) {
        if is_game_dir(&candidate) {
            detected.game_path = Some(candidate.to_string_lossy().into_owned());
            break;
        }
    }

    // Mods dizini: game_path/Mods > sabit yedekler.
    if let Some(game) = detected.game_path.clone() {
        detected.mods_path = detected_dir(Path::new(&game).join("Mods"));
    }
    if detected.mods_path.is_none() {
        for candidate in legacy_mods_candidates() {
            if let Some(found) = detected_dir(candidate) {
                detected.mods_path = Some(found);
                break;
            }
        }
    }

    // game_path bulunamadıysa Mods klasörünün üst dizini kurulum klasörüdür (eski davranış).
    if detected.game_path.is_none() {
        if let Some(mods_path) = detected.mods_path.clone() {
            if let Some(parent) = Path::new(&mods_path).parent() {
                detected.game_path = detected_dir(parent.to_path_buf());
            }
        }
    }

    // Çalıştırılabilir dosya.
    if let Some(game) = detected.game_path.clone() {
        detected.exe_path =
            find_game_exe(Path::new(&game)).map(|path| path.to_string_lossy().into_owned());
    }
    detected.executable_path = detected.exe_path.clone();
    if detected.executable_path.is_none() {
        if let Some(mods_path) = detected.mods_path.clone() {
            if let Some(parent) = Path::new(&mods_path).parent() {
                if let Some(exe) = find_game_exe(parent) {
                    detected.executable_path = Some(exe.to_string_lossy().into_owned());
                }
            }
        }
    }

    // ModsConfig.xml.
    for candidate in mods_config_candidates(&steam_roots) {
        if candidate.is_file() {
            detected.config_path = Some(candidate.to_string_lossy().into_owned());
            break;
        }
    }

    // SteamCMD.
    detected.steamcmd_path = detect_steamcmd_path();

    detected
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detect_rimworld_paths_smoke() {
        let detected = detect_rimworld_paths();
        println!("mods_path      = {:?}", detected.mods_path);
        println!("config_path    = {:?}", detected.config_path);
        println!("executable_path= {:?}", detected.executable_path);
        println!("game_path      = {:?}", detected.game_path);
        println!("exe_path       = {:?}", detected.exe_path);
        println!("workshop_path  = {:?}", detected.workshop_path);
        println!("steamcmd_path  = {:?}", detected.steamcmd_path);

        // Paniklemediğini ve dönen yolların gerçekten dizin olduğunu doğrula.
        if let Some(game) = &detected.game_path {
            assert!(Path::new(game).is_dir(), "game_path dizin olmalı: {}", game);
        }
        if let Some(mods) = &detected.mods_path {
            assert!(Path::new(mods).is_dir(), "mods_path dizin olmalı: {}", mods);
        }
        if let Some(workshop) = &detected.workshop_path {
            assert!(
                Path::new(workshop).is_dir(),
                "workshop_path dizin olmalı: {}",
                workshop
            );
        }
    }
}
