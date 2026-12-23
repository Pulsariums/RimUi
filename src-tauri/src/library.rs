//! Kurulu mod klasörlerinin yönetimi: listeleme, içeri alma, paketleme ve çöp kutusuna taşıma.

use crate::mod_engine::xml_parser::parse_about_xml;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs::File;
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use tauri::Emitter;

/// Paketin içindeki mod listesi; açılınca preset kurulabilir.
const PRESET_FILE: &str = "RimUI-preset.json";
const MAX_UNPACKED: u64 = 20 * 1024 * 1024 * 1024;

#[derive(Serialize, Clone, Debug)]
pub struct LibraryItem {
    pub folder: String,
    pub path: String,
    /// Boşsa About.xml okunamıyor demektir.
    pub package_id: String,
    pub name: String,
    pub author: String,
    /// Modun kendi sürüm numarası; çoğu mod yazmaz.
    pub version: String,
    pub supported_versions: Vec<String>,
    pub modified_ms: u64,
    pub workshop_id: String,
    pub problem: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
pub struct PackPreset {
    pub name: String,
    pub mods: Vec<String>,
    #[serde(default)]
    pub groups: Vec<PackGroup>,
    /// Senaryo kimlikleri. `mods` içinde olsalardı eski RimUI onları oyunun listesine yazardı.
    #[serde(default)]
    pub scenarios: Vec<String>,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub game_version: String,
    /// Paket kimliği → ad ve Atölye kimliği: alan kişi eksik modları buradan indirir.
    #[serde(default)]
    pub info: HashMap<String, PackInfo>,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(default)]
pub struct PackInfo {
    pub name: String,
    pub workshop_id: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct PackGroup {
    pub name: String,
    pub mods: Vec<String>,
}

#[derive(Serialize, Clone, Copy, Debug, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum ImportStatus {
    Added,
    /// Aynı klasör veya aynı mod zaten kurulu; `replace` istenmeden dokunulmaz.
    Exists,
    /// Mod değil, mod listesi dosyası.
    List,
    /// Senaryo; pasif olarak kütüphaneye eklendi.
    Scenario,
    /// Birebir aynısı zaten var; yapılacak iş yoktur.
    Same,
    NotAMod,
    Unsupported,
    Failed,
}

#[derive(Serialize, Clone, Debug)]
pub struct ImportResult {
    pub source: String,
    pub name: String,
    pub status: ImportStatus,
    pub message: String,
}

#[derive(Serialize, Clone, Debug, Default)]
pub struct ImportReport {
    pub results: Vec<ImportResult>,
    pub preset: Option<PackPreset>,
}

/// About/About.xml: klasör ve dosya adının harf büyüklüğü moddan moda değişir.
pub(crate) fn about_file(root: &Path) -> Option<PathBuf> {
    let find = |dir: &Path, name: &str| {
        std::fs::read_dir(dir).ok()?.flatten().find(|e| e.file_name().eq_ignore_ascii_case(name)).map(|e| e.path())
    };
    find(&find(root, "About")?, "About.xml").filter(|p| p.is_file())
}

pub(crate) fn has_about(dir: &Path) -> bool {
    about_file(dir).is_some()
}

pub(crate) fn folder_name(path: &Path) -> String {
    path.file_name().unwrap_or_default().to_string_lossy().into_owned()
}

pub(crate) fn modified_ms(dir: &Path) -> u64 {
    std::fs::metadata(dir)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_millis() as u64)
}

/// Atölye kimliği: klasör adı ya da yayımlanan her modun taşıdığı About/PublishedFileId.txt.
pub(crate) fn workshop_id_of(dir: &Path) -> String {
    let valid = |s: &str| s.len() >= 6 && s.bytes().all(|b| b.is_ascii_digit());
    let folder = folder_name(dir);
    if valid(&folder) {
        return folder;
    }
    about_file(dir)
        .and_then(|about| std::fs::read_to_string(about.with_file_name("PublishedFileId.txt")).ok())
        .map(|t| t.trim_start_matches('\u{feff}').trim().to_string())
        .filter(|t| valid(t))
        .unwrap_or_default()
}

pub(crate) fn package_id_of(dir: &Path) -> Option<String> {
    about_file(dir).and_then(|p| parse_about_xml(p).ok()).map(|m| m.package_id.to_lowercase())
}

fn describe(path: &Path) -> LibraryItem {
    let folder = folder_name(path);
    let mut item = LibraryItem {
        name: folder.clone(),
        folder,
        path: path.to_string_lossy().into_owned(),
        package_id: String::new(),
        author: String::new(),
        version: String::new(),
        supported_versions: Vec::new(),
        modified_ms: modified_ms(path),
        workshop_id: workshop_id_of(path),
        problem: String::new(),
    };
    match about_file(path).ok_or_else(|| "About.xml yok".to_string()).and_then(parse_about_xml) {
        Ok(m) => {
            item.package_id = m.package_id;
            item.name = m.name;
            item.author = m.author;
            item.version = m.version;
            item.supported_versions = m.supported_versions;
        }
        Err(e) => item.problem = e,
    }
    item
}

/// Mods klasöründeki her klasör; aynı modun kopyaları ve bozuk modlar da görünür.
pub fn list(mods_dir: &Path) -> Result<Vec<LibraryItem>, String> {
    let entries = std::fs::read_dir(mods_dir).map_err(|e| format!("{}: {e}", mods_dir.display()))?;
    let mut items: Vec<LibraryItem> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.is_dir() && !folder_name(p).starts_with('.'))
        .map(|p| describe(&p))
        .collect();
    items.sort_by_key(|i| i.name.to_lowercase());
    Ok(items)
}

pub(crate) fn folder_size(dir: &Path) -> u64 {
    std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| match e.file_type() {
            Ok(t) if t.is_dir() => folder_size(&e.path()),
            Ok(t) if t.is_file() => e.metadata().map_or(0, |m| m.len()),
            _ => 0,
        })
        .sum()
}

/// Yalnız Mods klasörünün doğrudan alt klasörlerine izin verir.
pub(crate) fn owned_folder(mods_dir: &Path, path: &str) -> Result<PathBuf, String> {
    let path = Path::new(path);
    let root = mods_dir.canonicalize().map_err(|e| format!("{}: {e}", mods_dir.display()))?;
    let parent = path.parent().and_then(|p| p.canonicalize().ok());
    match path.components().next_back() {
        Some(Component::Normal(_)) if parent.as_deref() == Some(root.as_path()) && path.is_dir() => Ok(path.to_path_buf()),
        _ => Err(format!("Mods klasöründe değil: {}", path.display())),
    }
}

fn copy_dir(from: &Path, to: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(to)?;
    for entry in std::fs::read_dir(from)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        let target = to.join(entry.file_name());
        if kind.is_dir() {
            copy_dir(&entry.path(), &target)?;
        } else if kind.is_file() {
            std::fs::copy(entry.path(), target)?;
        }
    }
    Ok(())
}

/// Bırakılan klasörün kendisi mod değilse içindeki modlar aranır.
fn mod_roots(dir: &Path, depth: u8) -> Vec<PathBuf> {
    if about_file(dir).is_some() {
        return vec![dir.to_path_buf()];
    }
    if depth == 0 {
        return Vec::new();
    }
    let mut found: Vec<PathBuf> = std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
        .flat_map(|e| mod_roots(&e.path(), depth - 1))
        .collect();
    found.sort();
    found
}

fn unzip(archive: &Path, into: &Path) -> Result<Option<PackPreset>, String> {
    let file = File::open(archive).map_err(|e| e.to_string())?;
    let mut zip = zip::ZipArchive::new(std::io::BufReader::new(file)).map_err(|e| e.to_string())?;
    let mut left = MAX_UNPACKED;
    let mut preset = None;
    for i in 0..zip.len() {
        let mut entry = zip.by_index(i).map_err(|e| e.to_string())?;
        // Klasör dışına çıkan yollar (`../`, mutlak yol) atlanır.
        let Some(relative) = entry.enclosed_name() else { continue };
        let target = into.join(&relative);
        if entry.is_dir() {
            std::fs::create_dir_all(&target).map_err(|e| e.to_string())?;
            continue;
        }
        if entry.is_symlink() {
            continue;
        }
        if relative == Path::new(PRESET_FILE) {
            let mut text = String::new();
            entry.by_ref().take(4 * 1024 * 1024).read_to_string(&mut text).map_err(|e| e.to_string())?;
            preset = serde_json::from_str(&text).ok();
            continue;
        }
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let mut out = File::create(&target).map_err(|e| format!("{}: {e}", target.display()))?;
        let written = std::io::copy(&mut entry.by_ref().take(left + 1), &mut out).map_err(|e| e.to_string())?;
        left = left.checked_sub(written).ok_or("Arşiv çok büyük")?;
    }
    Ok(preset)
}

struct Installer<'a> {
    mods_dir: &'a Path,
    /// Paket kimliği → kurulu klasörler.
    installed: HashMap<String, Vec<PathBuf>>,
    replace: bool,
    discard: &'a dyn Fn(&Path) -> Result<(), String>,
}

impl Installer<'_> {
    fn place(&mut self, root: &Path, name: &str, move_it: bool) -> Result<(ImportStatus, String), String> {
        let info = describe(root);
        let label = if info.package_id.is_empty() { name.to_string() } else { info.name.clone() };
        let target = self.mods_dir.join(name);
        let mut old: Vec<PathBuf> = self.installed.get(&info.package_id).cloned().unwrap_or_default();
        if target.exists() && !old.contains(&target) {
            old.push(target.clone());
        }
        // Mods klasöründeki bir modun kendisi yeniden bırakıldıysa yapılacak iş yoktur.
        if !old.is_empty() && (!self.replace || old.iter().any(|o| o.canonicalize().ok() == root.canonicalize().ok())) {
            return Ok((ImportStatus::Exists, label));
        }
        // Yeni kopya tam olarak hazır olmadan eskisine dokunulmaz.
        let staged = self.mods_dir.join(format!(".rimui-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&staged);
        let prepared = if move_it { std::fs::rename(root, &staged) } else { copy_dir(root, &staged) };
        let done = prepared.map_err(|e| e.to_string()).and_then(|()| {
            for path in &old {
                (self.discard)(path)?;
            }
            std::fs::rename(&staged, &target).map_err(|e| e.to_string())
        });
        if let Err(e) = done {
            let _ = std::fs::remove_dir_all(&staged);
            return Err(e);
        }
        self.installed.insert(info.package_id, vec![target]);
        Ok((ImportStatus::Added, label))
    }
}

pub fn import(
    mods_dir: &Path,
    sources: &[String],
    replace: bool,
    config_path: &str,
    discard: &dyn Fn(&Path) -> Result<(), String>,
) -> Result<ImportReport, String> {
    let place_scenario = |file: &Path| {
        use crate::scenarios::{add, folders, Added};
        match folders(config_path).and_then(|f| add(file, &f, replace, discard)) {
            Ok((Added::New, name)) => (name, ImportStatus::Scenario, String::new()),
            Ok((Added::Exists, name)) => (name, ImportStatus::Exists, String::new()),
            Ok((Added::Same, name)) => (name, ImportStatus::Same, String::new()),
            Err(e) => (folder_name(file), ImportStatus::Failed, e),
        }
    };
    let mut installed: HashMap<String, Vec<PathBuf>> = HashMap::new();
    for item in list(mods_dir)?.into_iter().filter(|i| !i.package_id.is_empty()) {
        installed.entry(item.package_id).or_default().push(item.path.into());
    }
    let mut installer = Installer { mods_dir, installed, replace, discard };
    let mut report = ImportReport::default();
    for source in sources {
        let path = Path::new(source);
        let extension = path.extension().unwrap_or_default().to_string_lossy().to_lowercase();
        let mut add = |name: String, status, message: String| {
            report.results.push(ImportResult { source: source.clone(), name, status, message })
        };
        let temp = mods_dir.join(format!(".rimui-zip-{}", std::process::id()));
        let (roots, from_zip) = if path.is_dir() {
            (mod_roots(path, 2), false)
        } else if extension == "zip" || extension == "rimui" {
            let _ = std::fs::remove_dir_all(&temp);
            match std::fs::create_dir_all(&temp).map_err(|e| e.to_string()).and_then(|()| unzip(path, &temp)) {
                Ok(preset) => report.preset = preset.or(report.preset.take()),
                Err(e) => {
                    let _ = std::fs::remove_dir_all(&temp);
                    add(folder_name(path), ImportStatus::Failed, e);
                    continue;
                }
            }
            (mod_roots(&temp, 3), true)
        } else if extension == "rsc" {
            let (name, status, message) = place_scenario(path);
            add(name, status, message);
            continue;
        } else {
            let status = match extension.as_str() {
                "rml" | "xml" | "rws" | "rmod" | "json" | "txt" => ImportStatus::List,
                _ => ImportStatus::Unsupported,
            };
            add(folder_name(path), status, String::new());
            continue;
        };
        let scenarios = crate::scenarios::files_in(if from_zip { &temp } else { path }, 3);
        for file in &scenarios {
            let (name, status, message) = place_scenario(file);
            add(name, status, message);
        }
        // Yalnız liste taşıyan .rimui dosyasında mod klasörü olmaması hata değildir.
        if roots.is_empty() && scenarios.is_empty() && !(from_zip && report.preset.is_some()) {
            add(folder_name(path), ImportStatus::NotAMod, String::new());
        }
        for root in roots {
            // Arşivin kökü modun kendisiyse klasör adı arşivin adından gelir.
            let name = if root == temp { path.file_stem().unwrap_or_default().to_string_lossy().into_owned() } else { folder_name(&root) };
            match installer.place(&root, &name, from_zip) {
                Ok((status, label)) => add(label, status, String::new()),
                Err(e) => add(name, ImportStatus::Failed, e),
            }
        }
        if from_zip {
            let _ = std::fs::remove_dir_all(&temp);
        }
    }
    Ok(report)
}

/// Zaten sıkıştırılmış biçimler yeniden sıkıştırılmaz.
fn is_packed(path: &Path) -> bool {
    let ext = path.extension().unwrap_or_default().to_string_lossy().to_lowercase();
    ["png", "jpg", "jpeg", "ogg", "mp3", "zip", "webp"].contains(&ext.as_str())
}

pub fn export(folders: &[PathBuf], scenarios: &[PathBuf], preset: Option<&PackPreset>, target: &Path, mut progress: impl FnMut(u64)) -> Result<(), String> {
    fn add(zip: &mut zip::ZipWriter<std::io::BufWriter<File>>, dir: &Path, prefix: &str, copied: &mut dyn FnMut(u64)) -> Result<(), String> {
        for entry in std::fs::read_dir(dir).map_err(|e| e.to_string())?.flatten() {
            let kind = entry.file_type().map_err(|e| e.to_string())?;
            let name = format!("{prefix}/{}", entry.file_name().to_string_lossy());
            if kind.is_dir() {
                add(zip, &entry.path(), &name, copied)?;
            } else if kind.is_file() {
                let size = entry.metadata().map_or(0, |m| m.len());
                let method = if is_packed(&entry.path()) { zip::CompressionMethod::Stored } else { zip::CompressionMethod::Deflated };
                let options = zip::write::SimpleFileOptions::default().compression_method(method).large_file(size >= u32::MAX as u64);
                zip.start_file(name, options).map_err(|e| e.to_string())?;
                let mut file = File::open(entry.path()).map_err(|e| format!("{}: {e}", entry.path().display()))?;
                std::io::copy(&mut file, zip).map_err(|e| e.to_string())?;
                copied(size);
            }
        }
        Ok(())
    }

    let total = folders.iter().map(|f| folder_size(f)).sum::<u64>().max(1);
    let mut part = target.as_os_str().to_owned();
    part.push(".part");
    let part = PathBuf::from(part);
    let result = (|| {
        let file = File::create(&part).map_err(|e| format!("{}: {e}", part.display()))?;
        let mut zip = zip::ZipWriter::new(std::io::BufWriter::new(file));
        let mut done = 0;
        let mut copied = |bytes: u64| {
            done += bytes;
            progress((done * 100 / total).min(100));
        };
        for folder in folders {
            add(&mut zip, folder, &folder_name(folder), &mut copied)?;
        }
        for file in scenarios {
            zip.start_file(format!("Scenarios/{}", folder_name(file)), zip::write::SimpleFileOptions::default()).map_err(|e| e.to_string())?;
            zip.write_all(&std::fs::read(file).map_err(|e| format!("{}: {e}", file.display()))?).map_err(|e| e.to_string())?;
        }
        if let Some(preset) = preset {
            zip.start_file(PRESET_FILE, zip::write::SimpleFileOptions::default()).map_err(|e| e.to_string())?;
            let json = serde_json::to_vec_pretty(preset).map_err(|e| e.to_string())?;
            zip.write_all(&json).map_err(|e| e.to_string())?;
        }
        zip.finish().map_err(|e| e.to_string())?.flush().map_err(|e| e.to_string())?;
        std::fs::rename(&part, target).map_err(|e| e.to_string())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&part);
    }
    result
}

pub(crate) fn to_trash(path: &Path) -> Result<(), String> {
    trash::delete(path).map_err(|e| format!("{}: {e}", path.display()))
}

pub(crate) async fn blocking<T: Send + 'static>(work: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tokio::task::spawn_blocking(work).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn library_list(mods_dir: String) -> Result<Vec<LibraryItem>, String> {
    blocking(move || list(Path::new(&mods_dir))).await
}

/// Mod listesi dosyasının metni. `.rimui` içinden yalnız liste, oyun kaydından yalnız başlık okunur
/// (kayıt yüzlerce MB olabilir, mod listesi başındadır).
pub fn read_list(path: &Path) -> Result<String, String> {
    let fail = |e: &dyn std::fmt::Display| format!("{}: {e}", path.display());
    let extension = path.extension().unwrap_or_default().to_string_lossy().to_lowercase();
    let mut text = String::new();
    if extension == "rimui" || extension == "zip" {
        let mut zip = zip::ZipArchive::new(File::open(path).map_err(|e| fail(&e))?).map_err(|e| fail(&e))?;
        let entry = zip.by_name(PRESET_FILE).map_err(|e| fail(&e))?;
        entry.take(4 * 1024 * 1024).read_to_string(&mut text).map_err(|e| fail(&e))?;
        return Ok(text);
    }
    let mut bytes = Vec::new();
    File::open(path).and_then(|f| f.take(8 * 1024 * 1024).read_to_end(&mut bytes)).map_err(|e| fail(&e))?;
    text = String::from_utf8_lossy(&bytes).into_owned();
    if extension == "rws" {
        let end = text.find("</meta>").ok_or_else(|| fail(&"kayıtta mod listesi yok"))?;
        text.truncate(end);
    }
    Ok(text)
}

#[tauri::command]
pub async fn read_mod_list(path: String) -> Result<String, String> {
    blocking(move || read_list(Path::new(&path))).await
}

/// Kaydetme penceresinde seçilen yere mod listesi yazar.
#[tauri::command]
pub async fn export_text_file(path: String, content: String) -> Result<(), String> {
    blocking(move || {
        let target = Path::new(&path);
        let extension = target.extension().unwrap_or_default().to_string_lossy().to_lowercase();
        if !target.is_absolute() || !["rml", "xml", "txt"].contains(&extension.as_str()) {
            return Err(format!("Geçersiz dosya adı: {path}"));
        }
        std::fs::write(target, content).map_err(|e| format!("{path}: {e}"))
    })
    .await
}

/// Klasör boyutları ayrı istenir: büyük kütüphanede uzun sürer, listeyi bekletmez.
#[tauri::command]
pub async fn library_sizes(mods_dir: String, paths: Vec<String>) -> Result<HashMap<String, u64>, String> {
    blocking(move || {
        Ok(paths.into_iter().filter_map(|p| Some((folder_size(&owned_folder(Path::new(&mods_dir), &p).ok()?), p))).map(|(s, p)| (p, s)).collect())
    })
    .await
}

#[tauri::command]
pub async fn library_import(mods_dir: String, sources: Vec<String>, replace: bool, config_path: String) -> Result<ImportReport, String> {
    let report = blocking(move || import(Path::new(&mods_dir), &sources, replace, &config_path, &to_trash)).await;
    crate::invalidate_scan_cache();
    report
}

#[tauri::command]
pub async fn library_export(
    window: tauri::Window,
    mods_dir: String,
    paths: Vec<String>,
    preset: Option<PackPreset>,
    target: String,
    scenarios: Vec<String>,
    config_path: String,
) -> Result<(), String> {
    blocking(move || {
        let folders = paths.iter().map(|p| owned_folder(Path::new(&mods_dir), p)).collect::<Result<Vec<_>, _>>()?;
        let scenarios = if scenarios.is_empty() {
            Vec::new()
        } else {
            let dir = crate::scenarios::folders(&config_path)?;
            scenarios.iter().map(|p| crate::scenarios::owned_file(&dir, p)).collect::<Result<Vec<_>, _>>()?
        };
        let mut last = 0;
        export(&folders, &scenarios, preset.as_ref(), Path::new(&target), |percent| {
            if percent != last {
                last = percent;
                let _ = window.emit("library-export-progress", percent);
            }
        })
    })
    .await
}

/// Çöp kutusuna taşır. Taşınamayanları (yol, neden) olarak döndürür.
#[tauri::command]
pub async fn library_delete(mods_dir: String, paths: Vec<String>) -> Result<Vec<(String, String)>, String> {
    let failed = blocking(move || {
        Ok(paths
            .into_iter()
            .filter_map(|p| {
                let result = owned_folder(Path::new(&mods_dir), &p).and_then(|f| to_trash(&f));
                result.err().map(|e| (p, e))
            })
            .collect())
    })
    .await;
    crate::invalidate_scan_cache();
    failed
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("rimui_library_{name}_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn make_mod(dir: &Path, folder: &str, id: &str, text: &str) -> PathBuf {
        let root = dir.join(folder);
        std::fs::create_dir_all(root.join("About")).unwrap();
        std::fs::write(root.join("About/About.xml"), format!("<ModMetaData><packageId>{id}</packageId><name>{id}</name></ModMetaData>")).unwrap();
        std::fs::write(root.join("veri.txt"), text).unwrap();
        root
    }

    fn remove(p: &Path) -> Result<(), String> {
        std::fs::remove_dir_all(p).map_err(|e| e.to_string())
    }

    fn statuses(r: &ImportReport) -> Vec<ImportStatus> {
        r.results.iter().map(|r| r.status).collect()
    }

    fn text(p: PathBuf) -> String {
        p.display().to_string()
    }

    #[test]
    fn workshop_id_comes_from_folder_or_published_file() {
        let d = temp("wid");
        let numeric = make_mod(&d, "3562365100", "a.a", "");
        let named = make_mod(&d, "RunAndGun", "b.b", "");
        let local = make_mod(&d, "yerel", "c.c", "");
        std::fs::write(named.join("About/PublishedFileId.txt"), "\u{feff}1204108550\r\n").unwrap();
        assert_eq!([workshop_id_of(&numeric), workshop_id_of(&named), workshop_id_of(&local)], ["3562365100", "1204108550", ""]);

        // Güncelleme adı farklı klasörün içine kurulur, kopya oluşmaz.
        let out = temp("wid_src");
        let fresh = make_mod(&out, "1204108550", "B.b", "yeni");
        std::fs::write(fresh.join("About/PublishedFileId.txt"), "1204108550").unwrap();
        crate::steamcmd::install_directory_staged(&fresh, d.to_str().unwrap(), "1204108550", false).unwrap();
        assert!(!d.join("1204108550").exists());
        assert_eq!(std::fs::read_to_string(named.join("veri.txt")).unwrap(), "yeni");
        for p in [d, out] {
            std::fs::remove_dir_all(p).unwrap();
        }
    }

    #[test]
    fn list_only_pack_and_save_header_are_readable() {
        let d = temp("rimui");
        let preset = PackPreset { name: "P".into(), mods: vec!["a.a".into()], description: "d".into(), ..Default::default() };
        let file = d.join("p.rimui");
        export(&[], &[], Some(&preset), &file, |_| {}).unwrap();
        assert_eq!(serde_json::from_str::<PackPreset>(&read_list(&file).unwrap()).unwrap(), preset);
        let r = import(&d, &[text(file)], false, "", &remove).unwrap();
        assert!(r.results.is_empty() && r.preset == Some(preset));

        std::fs::write(d.join("s.rws"), "<savegame><meta><modIds><li>a.a</li></modIds></meta><game><li>x</li></game></savegame>").unwrap();
        let header = read_list(&d.join("s.rws")).unwrap();
        assert!(header.contains("a.a") && !header.contains("<game>"));
        std::fs::remove_dir_all(d).unwrap();
    }

    #[test]
    fn list_shows_duplicates_and_broken_mods() {
        let d = temp("list");
        make_mod(&d, "1", "a.a", "");
        make_mod(&d, "2", "a.a", "");
        std::fs::create_dir_all(d.join("bozuk")).unwrap();
        let items = list(&d).unwrap();
        assert_eq!(items.iter().filter(|i| i.package_id == "a.a").count(), 2);
        assert!(items.iter().any(|i| i.folder == "bozuk" && !i.problem.is_empty()));
        std::fs::remove_dir_all(d).unwrap();
    }

    #[test]
    fn folders_are_copied_and_existing_mods_need_consent() {
        let (d, out) = (temp("copy"), temp("copy_src"));
        make_mod(&d, "eski", "a.a", "eski");
        let source = make_mod(&out, "yeni", "a.a", "yeni");
        make_mod(&out.join("grup"), "b", "b.b", "");
        let sources = vec![text(source.clone()), text(out.join("grup")), text(out.join("x.rar")), text(out.join("liste.xml"))];
        let r = import(&d, &sources, false, "", &remove).unwrap();
        assert_eq!(statuses(&r), [ImportStatus::Exists, ImportStatus::Added, ImportStatus::Unsupported, ImportStatus::List]);
        assert_eq!(std::fs::read_to_string(d.join("eski/veri.txt")).unwrap(), "eski");

        let r = import(&d, &sources[..1], true, "", &remove).unwrap();
        assert_eq!(statuses(&r), [ImportStatus::Added]);
        assert!(!d.join("eski").exists() && source.exists());
        assert_eq!(std::fs::read_to_string(d.join("yeni/veri.txt")).unwrap(), "yeni");
        // Kurulu klasörün kendisi bırakılırsa silinmez.
        let r = import(&d, &[text(d.join("yeni"))], true, "", &remove).unwrap();
        assert_eq!(statuses(&r), [ImportStatus::Exists]);
        assert!(d.join("yeni").exists());
        // Eskisi atılamıyorsa yeni kopya da bırakılmaz.
        let r = import(&d, &sources[..1], true, "", &|_| Err("kilitli".into())).unwrap();
        assert_eq!(statuses(&r), [ImportStatus::Failed]);
        assert!(d.join("yeni").exists() && std::fs::read_dir(&d).unwrap().flatten().all(|e| !folder_name(&e.path()).starts_with('.')));
        std::fs::remove_dir_all(d).unwrap();
        std::fs::remove_dir_all(out).unwrap();
    }

    #[test]
    fn pack_round_trip_keeps_mods_and_preset() {
        let (d, e) = (temp("pack"), temp("pack_out"));
        let folders = [make_mod(&d, "1", "a.a", "x"), make_mod(&d, "2", "b.b", "y")];
        let preset = PackPreset { name: "Paket".into(), mods: vec!["b.b".into(), "a.a".into()], groups: vec![PackGroup { name: "G".into(), mods: vec!["a.a".into()] }], ..Default::default() };
        let target = e.join("paket.zip");
        let mut last = 0;
        export(&folders, &[], Some(&preset), &target, |p| last = p).unwrap();
        assert_eq!(last, 100);
        let new_dir = e.join("Mods");
        std::fs::create_dir_all(&new_dir).unwrap();
        let r = import(&new_dir, &[text(target)], false, "", &remove).unwrap();
        assert_eq!(statuses(&r), [ImportStatus::Added, ImportStatus::Added]);
        assert_eq!(r.preset, Some(preset));
        assert_eq!(std::fs::read_to_string(new_dir.join("2/veri.txt")).unwrap(), "y");
        std::fs::remove_dir_all(d).unwrap();
        std::fs::remove_dir_all(e).unwrap();
    }

    #[test]
    fn archive_with_mod_at_top_uses_its_own_name_and_cannot_escape() {
        let d = temp("zipslip");
        let mods = d.join("Mods");
        std::fs::create_dir_all(&mods).unwrap();
        let path = d.join("Guzel Mod.zip");
        let mut zip = zip::ZipWriter::new(File::create(&path).unwrap());
        for (name, body) in [("About/About.xml", "<ModMetaData><packageId>c.c</packageId><name>C</name></ModMetaData>"), ("../../kacak.txt", "x")] {
            zip.start_file(name, zip::write::SimpleFileOptions::default()).unwrap();
            zip.write_all(body.as_bytes()).unwrap();
        }
        zip.finish().unwrap();
        let r = import(&mods, &[text(path)], false, "", &remove).unwrap();
        assert_eq!(statuses(&r), [ImportStatus::Added]);
        assert!(mods.join("Guzel Mod/About/About.xml").exists());
        assert!(!d.join("kacak.txt").exists() && !std::env::temp_dir().join("kacak.txt").exists());
        std::fs::remove_dir_all(d).unwrap();
    }

    #[test]
    fn only_direct_children_can_be_deleted() {
        let d = temp("owned");
        make_mod(&d, "1", "a.a", "");
        assert!(owned_folder(&d, &text(d.join("1"))).is_ok());
        for bad in [text(d.clone()), text(d.join("1/About")), text(d.join("..")), text(d.join("1/..")), "/".into(), "".into()] {
            assert!(owned_folder(&d, &bad).is_err(), "{bad}");
        }
        std::fs::remove_dir_all(d).unwrap();
    }
}
