//! Ortak yol güvenliği.
//!
//! Komutlara gelen kullanıcı girdisi yolları burada doğrulanır:
//! - `child_of`: kök dizin + tek bileşenli göreli ad (Mods/<mod_id>).
//! - `guarded_write_target`: uygulama veri dizini, ModsConfig.xml veya kullanıcı
//!   dışa aktarma dizini (Documents/Desktop/Downloads, OneDrive dahil).
//! - `guarded_cache_delete`: yalnız uygulama veri dizinindeki önbellek dosyası.
//! - `launch_guard`: yalnız RimWorld kurulum dizinindeki RimWorld exe'si.

use std::path::{Component, Path, PathBuf};

/// Uygulamanın kullandığı veri dizini adları (%LOCALAPPDATA%/<ad>).
const APP_DATA_DIR_NAMES: [&str; 2] = ["RimWorldModHelper", "RimWorldForge"];

/// Kullanıcı dışa aktarma dizinleri (USERPROFILE altında, büyük/küçük harf duyarsız).
const USER_EXPORT_DIR_NAMES: [&str; 3] = ["Documents", "Desktop", "Downloads"];

/// OneDrive altında kabul edilen kullanıcı dizinleri.
const ONEDRIVE_EXPORT_DIR_NAMES: [&str; 2] = ["Documents", "Desktop"];

/// Kullanıcı dışa aktarmalarında izinli dosya uzantıları.
const USER_EXPORT_EXTENSIONS: [&str; 5] = ["json", "rmod", "txt", "xml", "md"];

/// RimWorld ModsConfig.xml'in bilinen yolu.
pub fn mods_config_path() -> Option<PathBuf> {
    if cfg!(target_os = "linux") {
        return Some(
            Path::new(&std::env::var_os("HOME")?)
                .join(".config/unity3d/Ludeon Studios/RimWorld by Ludeon Studios/Config/ModsConfig.xml"),
        );
    }
    let user_profile = std::env::var_os("USERPROFILE")?;
    Some(
        Path::new(&user_profile)
            .join("AppData")
            .join("LocalLow")
            .join("Ludeon Studios")
            .join("RimWorld by Ludeon Studios")
            .join("Config")
            .join("ModsConfig.xml"),
    )
}

/// Linux veri dizini: `$XDG_DATA_HOME` veya `~/.local/share` (diğer sistemlerde yok).
pub fn linux_data_dir() -> Option<PathBuf> {
    if !cfg!(target_os = "linux") {
        return None;
    }
    std::env::var_os("XDG_DATA_HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .or_else(|| Some(Path::new(&std::env::var_os("HOME")?).join(".local/share")))
}

/// Linux'ta yerelleştirilmiş Belgeler/Masaüstü/İndirilenler dizinleri (`user-dirs.dirs`).
fn linux_export_roots() -> Vec<PathBuf> {
    let Some(home) = std::env::var_os("HOME").filter(|_| cfg!(target_os = "linux")).map(PathBuf::from) else {
        return Vec::new();
    };
    let mut roots: Vec<PathBuf> = USER_EXPORT_DIR_NAMES.iter().map(|name| home.join(name)).collect();
    let text = std::fs::read_to_string(home.join(".config/user-dirs.dirs")).unwrap_or_default();
    for line in text.lines() {
        let Some((key, value)) = line.split_once('=') else { continue };
        if !["XDG_DOCUMENTS_DIR", "XDG_DESKTOP_DIR", "XDG_DOWNLOAD_DIR"].contains(&key.trim()) {
            continue;
        }
        if let Some(rel) = value.trim().trim_matches('"').strip_prefix("$HOME/") {
            if !rel.trim_matches('/').is_empty() {
                roots.push(home.join(rel));
            }
        }
    }
    roots.retain(|p| p.is_dir());
    roots
}

/// Uygulamanın kendi veri dizini; yoksa oluşturulur.
pub fn ensure_app_data_dir() -> Option<PathBuf> {
    let base = linux_data_dir().or_else(|| std::env::var_os("LOCALAPPDATA").map(PathBuf::from))?;
    let dir = base.join(APP_DATA_DIR_NAMES[0]);
    std::fs::create_dir_all(&dir).ok()?;
    Some(dir)
}

/// Uygulama veri dizinleri (var olmayanlar atlanır).
pub fn app_data_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if let Some(data) = linux_data_dir() {
        roots.extend(APP_DATA_DIR_NAMES.iter().map(|name| data.join(name)).filter(|p| p.is_dir()));
    }
    if let Some(local_app_data) = std::env::var_os("LOCALAPPDATA") {
        for name in APP_DATA_DIR_NAMES {
            let candidate = Path::new(&local_app_data).join(name);
            if candidate.is_dir() {
                roots.push(candidate);
            }
        }
    }
    if let Some(roaming) = std::env::var_os("APPDATA") {
        for name in APP_DATA_DIR_NAMES {
            let candidate = Path::new(&roaming).join(name);
            if candidate.is_dir() {
                roots.push(candidate);
            }
        }
    }
    roots
}

/// Bir aday yolun kök dizin içinde kaldığını `canonicalize` ile doğrular.
/// Aday henüz yoksa ebeveyni kanonikleştirilip tek dosya adı eklenir.
pub fn within(root: &Path, candidate: &Path) -> Result<PathBuf, String> {
    let root_canon = std::fs::canonicalize(root)
        .map_err(|e| format!("Kök dizin doğrulanamadı '{}': {e}", root.display()))?;
    let resolved = resolve_candidate(candidate)?;
    if !resolved.starts_with(&root_canon) {
        return Err(format!(
            "Yol kök dizin dışında: '{}' (kök: '{}')",
            candidate.display(),
            root_canon.display()
        ));
    }
    Ok(resolved)
}

/// `root` altındaki tek bileşenli göreli yolu doğrular ve kanonik yolunu döndürür.
///
/// Reddedilenler: boş ad, mutlak yol, `..`/`.` bileşeni, birden çok bileşen
/// (`a\b`), sürücü öneki (`C:foo`) ve `canonicalize` sonrası kök dışına çıkan yol.
pub fn child_of(root: &Path, rel: &str) -> Result<PathBuf, String> {
    let rel = rel.trim();
    if rel.is_empty() {
        return Err("Geçersiz ad: boş yol bileşeni".to_string());
    }
    let rel_path = Path::new(rel);
    if rel.contains('\\') {
        return Err(format!("Ters bölü içeren ad reddedildi: {rel}"));
    }
    if rel_path.is_absolute() {
        return Err(format!("Mutlak yol reddedildi: {rel}"));
    }
    let mut components = rel_path.components();
    let name = match (components.next(), components.next()) {
        (Some(Component::Normal(name)), None) => name.to_os_string(),
        _ => {
            return Err(format!(
                "Yalnız tek dosya/klasör adı kabul edilir (üst dizin veya çok bileşenli yol reddedildi): {rel}"
            ))
        }
    };

    let root_canon = std::fs::canonicalize(root)
        .map_err(|e| format!("Kök dizin doğrulanamadı '{}': {e}", root.display()))?;
    let candidate = root_canon.join(&name);
    let resolved = resolve_candidate(&candidate)?;
    if !resolved.starts_with(&root_canon) {
        return Err(format!(
            "Yol kök dizin dışında: '{}' (kök: '{}')",
            candidate.display(),
            root_canon.display()
        ));
    }
    Ok(resolved)
}

/// Kullanıcının dışa aktarma yapabileceği kök dizinler (var olmayanlar atlanır).
fn user_export_roots() -> Vec<PathBuf> {
    let mut roots = linux_export_roots();
    let Some(profile) = std::env::var_os("USERPROFILE") else {
        return roots;
    };
    let profile = Path::new(&profile);
    for name in USER_EXPORT_DIR_NAMES {
        let candidate = profile.join(name);
        if candidate.is_dir() {
            roots.push(candidate);
        }
    }
    for name in ONEDRIVE_EXPORT_DIR_NAMES {
        let candidate = profile.join("OneDrive").join(name);
        if candidate.is_dir() {
            roots.push(candidate);
        }
    }
    roots
}

/// Uzantı allowlist'i (`USER_EXPORT_EXTENSIONS`, büyük/küçük harf duyarsız).
fn has_user_export_extension(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| {
            USER_EXPORT_EXTENSIONS
                .iter()
                .any(|allowed| ext.eq_ignore_ascii_case(allowed))
        })
        .unwrap_or(false)
}

/// Kullanıcı dışa aktarma hedefini doğrular.
///
/// Kabul: mutlak yol, `..` yok, hedef dizin var, uzantı allowlist'te ve yol
/// `USERPROFILE\{Documents,Desktop,Downloads}` ya da `USERPROFILE\OneDrive\{Documents,Desktop}`
/// altında. Diğer her durum `Err`.
fn guarded_user_export_target(candidate: &Path) -> Result<PathBuf, String> {
    if !candidate.is_absolute() {
        return Err(format!(
            "Dışa aktarma yolu mutlak olmalı: {}",
            candidate.display()
        ));
    }
    if candidate
        .components()
        .any(|c| matches!(c, Component::ParentDir))
    {
        return Err(format!(
            "Dışa aktarma yolu üst dizin bileşeni içeremez: {}",
            candidate.display()
        ));
    }
    if !has_user_export_extension(candidate) {
        return Err(format!(
            "Dışa aktarma uzantısı desteklenmiyor (izinli: .json, .rmod, .txt, .xml, .md): {}",
            candidate.display()
        ));
    }
    let parent = candidate
        .parent()
        .ok_or_else(|| format!("Dışa aktarma hedef dizini geçersiz: {}", candidate.display()))?;
    if !parent.is_dir() {
        return Err(format!(
            "Dışa aktarma hedef dizini bulunamadı: {}",
            parent.display()
        ));
    }

    let mut last_err: Option<String> = None;
    for root in user_export_roots() {
        match within(&root, candidate) {
            Ok(resolved) => return Ok(resolved),
            Err(e) => last_err = Some(e),
        }
    }
    Err(match last_err {
        Some(e) => format!(
            "Dışa aktarma yolu kullanıcı dizinleri dışında: {} ({e})",
            candidate.display()
        ),
        None => format!(
            "Dışa aktarma yolu kullanıcı dizinleri dışında: {}",
            candidate.display()
        ),
    })
}

/// `write_text_file` hedefini doğrular: uygulama veri dizini, ModsConfig.xml
/// veya kullanıcı dışa aktarma dizinlerindeki allowlist uzantılı dosya.
pub fn guarded_write_target(path: &str) -> Result<PathBuf, String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("Dosya yolu boş olamaz".to_string());
    }
    let candidate = Path::new(trimmed);

    if let Some(config) = mods_config_path() {
        if let (Ok(cfg), Ok(target)) = (resolve_candidate(&config), resolve_candidate(candidate)) {
            if path_eq(&cfg, &target) {
                return Ok(target);
            }
        }
    }

    let mut last_err: Option<String> = None;
    for root in app_data_roots() {
        match within(&root, candidate) {
            Ok(resolved) => return Ok(resolved),
            Err(e) => last_err = Some(e),
        }
    }

    match guarded_user_export_target(candidate) {
        Ok(resolved) => Ok(resolved),
        Err(export_err) => Err(match last_err {
            Some(app_err) => format!("Bu konuma yazma izni yok: {trimmed} ({app_err}; {export_err})"),
            None => format!("Bu konuma yazma izni yok: {trimmed} ({export_err})"),
        }),
    }
}

/// `clear_mods_cache` hedefini doğrular: yalnız uygulama veri dizinindeki `.db` dosyası.
pub fn guarded_cache_delete(db_path: &str) -> Result<PathBuf, String> {
    let trimmed = db_path.trim();
    if trimmed.is_empty() {
        return Err("Önbellek yolu boş olamaz".to_string());
    }
    let candidate = Path::new(trimmed);
    let file_name = candidate
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| format!("Geçersiz önbellek yolu: {trimmed}"))?;
    if !file_name.to_ascii_lowercase().ends_with(".db") {
        return Err(format!("Önbellek dosyası .db olmalı: {trimmed}"));
    }

    let mut last_err: Option<String> = None;
    let input_resolved = resolve_candidate(candidate).ok();
    for root in app_data_roots() {
        match child_of(&root, file_name) {
            Ok(resolved) => {
                // Yalnız kök dizindeki bu dosya; çağıranın verdiği yol aynı dosyayı göstermeli.
                if input_resolved.as_ref().map(|input| path_eq(&resolved, input)).unwrap_or(false) {
                    return Ok(resolved);
                }
            }
            Err(e) => last_err = Some(e),
        }
    }
    Err(match last_err {
        Some(e) => format!("Önbellek dosyası uygulama veri dizininde değil: {trimmed} ({e})"),
        None => format!("Önbellek dosyası uygulama veri dizininde değil: {trimmed}"),
    })
}

/// `launch_game` hedefini doğrular: yalnız RimWorld kurulum dizinindeki RimWorld exe'si.
pub fn launch_guard(path: &str) -> Result<PathBuf, String> {
    const INVALID: &str = "RimWorld exe yolu doğrulanamadı";
    if path.trim().is_empty() {
        return Err(INVALID.to_string());
    }
    let candidate = Path::new(path.trim());
    let canonical = std::fs::canonicalize(candidate)
        .map_err(|e| format!("{INVALID}: {e}"))?;
    if !canonical.is_file() {
        return Err(format!("{INVALID}: dosya değil"));
    }

    let file_name = canonical
        .file_name()
        .map(|n| n.to_string_lossy().to_ascii_lowercase())
        .ok_or_else(|| INVALID.to_string())?;
    if !["rimworldwin64.exe", "rimworldwin.exe", "rimworldlinux"].contains(&file_name.as_str()) {
        return Err(format!("{INVALID}: RimWorld çalıştırılabilir dosyası değil"));
    }

    let parent = canonical
        .parent()
        .ok_or_else(|| INVALID.to_string())?;
    let parent_is_install_dir = parent
        .file_name()
        .map(|n| n.to_string_lossy().eq_ignore_ascii_case("RimWorld"))
        .unwrap_or(false);
    let has_game_data = ["RimWorldWin64_Data", "RimWorldWin_Data", "RimWorldLinux_Data"]
        .iter()
        .any(|name| parent.join(name).is_dir());
    if !has_game_data && !(parent_is_install_dir && parent.join("Mods").is_dir()) {
        return Err(format!("{INVALID}: RimWorld kurulum dizini değil"));
    }

    Ok(canonical)
}

/// Adayı kanonikleştirir; aday yoksa ebeveynini kanonikleştirip dosya adını ekler.
fn resolve_candidate(candidate: &Path) -> Result<PathBuf, String> {
    if let Ok(resolved) = std::fs::canonicalize(candidate) {
        return Ok(resolved);
    }
    let parent = candidate
        .parent()
        .ok_or_else(|| format!("Geçersiz yol: {}", candidate.display()))?;
    let name = candidate
        .file_name()
        .ok_or_else(|| format!("Geçersiz dosya adı: {}", candidate.display()))?;
    let parent_canon = std::fs::canonicalize(parent)
        .map_err(|e| format!("Yol doğrulanamadı '{}': {e}", parent.display()))?;
    Ok(parent_canon.join(name))
}

/// Windows'ta büyük/küçük harf duyarsız yol karşılaştırması.
fn path_eq(a: &Path, b: &Path) -> bool {
    a.to_string_lossy().eq_ignore_ascii_case(&b.to_string_lossy())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_root() -> PathBuf {
        std::env::temp_dir()
    }

    #[test]
    fn child_of_rejects_empty_parent_and_absolute() {
        let root = temp_root();
        assert!(child_of(&root, "").is_err());
        assert!(child_of(&root, "   ").is_err());
        assert!(child_of(&root, "..").is_err());
        assert!(child_of(&root, "../Windows").is_err());
        assert!(child_of(&root, "a/b").is_err());
        assert!(child_of(&root, "a\\b").is_err());
        assert!(child_of(&root, "C:\\Windows").is_err());
    }

    #[test]
    fn child_of_accepts_single_component() {
        let root = temp_root();
        assert!(child_of(&root, "mods_cache.db").is_ok());
    }

    #[test]
    fn launch_guard_rejects_empty_and_system_exe() {
        assert!(launch_guard("").is_err());
        assert!(launch_guard("   ").is_err());
        assert!(launch_guard("C:\\Windows\\System32\\calc.exe").is_err());
    }

    #[test]
    fn write_target_rejects_system_path() {
        assert!(guarded_write_target("C:\\Windows\\system.ini").is_err());
    }

    #[test]
    fn write_target_rejects_windows_ini() {
        assert!(guarded_write_target("C:\\Windows\\system.ini").is_err());
        assert!(guarded_write_target("C:\\Windows\\System32\\drivers\\etc\\hosts").is_err());
    }

    /// Documents dizini yoksa (kısıtlı CI/ortam) test atlanır: USERPROFILE altında
    /// gerçek bir Documents dizini olmadan kabul testi kurulamaz.
    #[test]
    fn write_target_accepts_documents_json() {
        let Some(profile) = std::env::var_os("USERPROFILE") else {
            return;
        };
        let documents = Path::new(&profile).join("Documents");
        if !documents.is_dir() {
            return;
        }
        let dir = documents.join(format!("rimui_safe_path_test_{}", std::process::id()));
        if std::fs::create_dir_all(&dir).is_err() {
            return;
        }
        let target = dir.join("export.json");
        let result = guarded_write_target(&target.to_string_lossy());
        let _ = std::fs::remove_dir_all(&dir);
        assert!(
            result.is_ok(),
            "Documents altındaki .json hedefi reddedildi: {:?}",
            result.err()
        );
    }
}
