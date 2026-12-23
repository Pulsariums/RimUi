//! Senaryolar (.rsc). Oyun onları Mods'tan değil, kayıtların yanındaki `Scenarios` klasöründen okur;
//! Steam aboneliği gerekmez.

use crate::library::{blocking, folder_name, has_about, modified_ms, owned_folder, to_trash};
use quick_xml::events::Event;
use serde::Serialize;
use std::path::{Path, PathBuf};

const MAX_BYTES: u64 = 16 * 1024 * 1024;

#[derive(Serialize, Clone, Debug, Default, PartialEq)]
pub struct ScenarioMod {
    /// 1.0 ve öncesinde paket kimliği yoktu; o dosyalarda boştur.
    pub package_id: String,
    pub workshop_id: String,
    pub name: String,
}

#[derive(Serialize, Clone, Debug, Default)]
pub struct Scenario {
    pub path: String,
    pub name: String,
    pub summary: String,
    pub game_version: String,
    pub workshop_id: String,
    pub modified_ms: u64,
    /// Senaryo kaydedilirken açık olan modlar.
    pub mods: Vec<ScenarioMod>,
    /// `false`: Mods klasöründe duruyor, oyun göremez.
    pub placed: bool,
}

fn is_scenario(path: &Path) -> bool {
    path.extension().is_some_and(|e| e.eq_ignore_ascii_case("rsc")) && path.is_file()
}

/// Klasördeki senaryolar. Mod klasörlerinin içine bakılmaz.
pub(crate) fn files_in(dir: &Path, depth: u8) -> Vec<PathBuf> {
    if has_about(dir) {
        return Vec::new();
    }
    let mut found = Vec::new();
    for path in std::fs::read_dir(dir).into_iter().flatten().flatten().map(|e| e.path()) {
        if is_scenario(&path) {
            found.push(path);
        } else if depth > 0 && path.is_dir() {
            found.extend(files_in(&path, depth - 1));
        }
    }
    found.sort();
    found
}

/// `…/Config/ModsConfig.xml` → `…/Scenarios`.
pub(crate) fn folder(config_path: &str) -> Result<PathBuf, String> {
    let config = Path::new(config_path);
    let named = config.file_name().is_some_and(|n| n.eq_ignore_ascii_case("ModsConfig.xml"));
    config
        .parent()
        .and_then(Path::parent)
        .filter(|root| named && root.is_absolute() && root.is_dir())
        .map(|root| root.join("Scenarios"))
        .ok_or_else(|| format!("Oyunun ayar klasörü bulunamadı: {config_path}"))
}

fn parse(text: &str) -> Result<Scenario, String> {
    let mut reader = quick_xml::Reader::from_str(text.trim_start_matches('\u{feff}'));
    reader.trim_text(true);
    let mut scenario = Scenario::default();
    let (mut ids, mut steam, mut names) = (Vec::new(), Vec::new(), Vec::new());
    let mut path: Vec<String> = Vec::new();
    let mut value = String::new();
    loop {
        match reader.read_event().map_err(|e| e.to_string())? {
            Event::Start(tag) => {
                path.push(String::from_utf8_lossy(tag.name().as_ref()).into_owned());
                value.clear();
            }
            Event::Text(t) => value.push_str(&t.unescape().map_err(|e| e.to_string())?),
            Event::CData(t) => value.push_str(&String::from_utf8_lossy(&t)),
            Event::End(_) => {
                let text = std::mem::take(&mut value);
                match path.iter().map(String::as_str).collect::<Vec<_>>()[..] {
                    ["savedscenario", "meta", "gameVersion"] => scenario.game_version = text,
                    ["savedscenario", "meta", "modIds", "li"] => ids.push(text),
                    ["savedscenario", "meta", "modSteamIds", "li"] => steam.push(text),
                    ["savedscenario", "meta", "modNames", "li"] => names.push(text),
                    ["savedscenario", "scenario", "name"] => scenario.name = text,
                    ["savedscenario", "scenario", "summary"] => scenario.summary = text,
                    ["savedscenario", "scenario", "publishedFileId"] => scenario.workshop_id = text,
                    _ => {}
                }
                path.pop();
            }
            Event::Eof => break,
            _ => {}
        }
    }
    if scenario.name.is_empty() {
        return Err("Senaryo dosyası değil".into());
    }
    if scenario.workshop_id == "0" {
        scenario.workshop_id.clear();
    }
    let numeric = |s: &str| s.len() >= 6 && s.bytes().all(|b| b.is_ascii_digit());
    scenario.mods = ids
        .into_iter()
        .enumerate()
        .map(|(i, id)| {
            let name = names.get(i).cloned().unwrap_or_else(|| id.clone());
            // Steam 1.6 ve öncesinde bazı kimlikleri DLC numarasıyla yazar; mod kimlikleri en az 8 hanelidir.
            let known = steam.get(i).filter(|s| s.len() >= 8 && numeric(s)).cloned().unwrap_or_default();
            if numeric(&id) {
                ScenarioMod { package_id: String::new(), workshop_id: id, name }
            } else if id == "Core" {
                ScenarioMod { package_id: "ludeon.rimworld".into(), workshop_id: known, name }
            } else {
                // Eski kimliklerde klasör adı yazar; paket kimliğinde her zaman nokta vardır.
                let package_id = if id.contains('.') { id.to_lowercase() } else { String::new() };
                ScenarioMod { package_id, workshop_id: known, name }
            }
        })
        .collect();
    Ok(scenario)
}

fn read(path: &Path, placed: bool) -> Result<Scenario, String> {
    let size = path.metadata().map_err(|e| e.to_string())?.len();
    if size > MAX_BYTES {
        return Err("Dosya çok büyük".into());
    }
    let bytes = std::fs::read(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let mut scenario = parse(&String::from_utf8_lossy(&bytes))?;
    scenario.path = path.to_string_lossy().into_owned();
    scenario.modified_ms = modified_ms(path);
    scenario.placed = placed;
    Ok(scenario)
}

fn list(folder: &Path, mods_dir: &Path) -> Vec<Scenario> {
    let inside = std::fs::read_dir(mods_dir).into_iter().flatten().flatten().map(|e| e.path());
    let misplaced = inside.filter(|p| p.is_dir() && !folder_name(p).starts_with('.')).flat_map(|p| files_in(&p, 0));
    let mut all: Vec<Scenario> = files_in(folder, 0)
        .into_iter()
        .map(|p| (p, true))
        .chain(misplaced.map(|p| (p, false)))
        .filter_map(|(p, placed)| read(&p, placed).map_err(|e| eprintln!("[scenarios] {}: {e}", p.display())).ok())
        .collect();
    all.sort_by_key(|s| (s.placed, s.name.to_lowercase()));
    all
}

/// Dosyayı `Scenarios` klasörüne kopyalar. Aynı Atölye öğesinin eskisi çöpe gider; adı aynı olan başka senaryo kalır.
pub(crate) fn place(file: &Path, folder: &Path, discard: &dyn Fn(&Path) -> Result<(), String>) -> Result<String, String> {
    let scenario = read(file, false)?;
    std::fs::create_dir_all(folder).map_err(|e| format!("{}: {e}", folder.display()))?;
    let bytes = std::fs::read(file).map_err(|e| e.to_string())?;
    let mut old = Vec::new();
    for other in files_in(folder, 0) {
        if std::fs::read(&other).is_ok_and(|b| b == bytes) {
            return Ok(scenario.name);
        }
        if !scenario.workshop_id.is_empty() && read(&other, true).is_ok_and(|o| o.workshop_id == scenario.workshop_id) {
            old.push(other);
        }
    }
    let part = folder.join(format!(".rimui-{}.part", std::process::id()));
    std::fs::write(&part, &bytes).map_err(|e| format!("{}: {e}", part.display()))?;
    for path in &old {
        if let Err(e) = discard(path) {
            let _ = std::fs::remove_file(&part);
            return Err(e);
        }
    }
    let stem = file.file_stem().unwrap_or_default().to_string_lossy().into_owned();
    let free = (1..).map(|n| folder.join(if n == 1 { format!("{stem}.rsc") } else { format!("{stem} ({n}).rsc") })).find(|p| !p.exists());
    std::fs::rename(&part, free.expect("sonsuz dizi")).map_err(|e| e.to_string())?;
    Ok(scenario.name)
}

/// Mods klasöründeki senaryo klasörünü yerine taşır; senaryo değilse `None`.
fn move_from_mods(source: &Path, folder: &Path, discard: &dyn Fn(&Path) -> Result<(), String>) -> Result<Option<String>, String> {
    let files = files_in(source, 0);
    let mut name = None;
    for file in &files {
        name = Some(place(file, folder, discard)?);
    }
    if name.is_some() {
        discard(source)?;
    }
    Ok(name)
}

#[tauri::command]
pub async fn scenario_list(config_path: String, mods_dir: String) -> Result<Vec<Scenario>, String> {
    blocking(move || Ok(list(&folder(&config_path)?, Path::new(&mods_dir)))).await
}

/// `source`: Mods klasöründeki bir klasörün yolu. Senaryo değilse dokunulmaz ve `null` döner.
#[tauri::command]
pub async fn scenario_place(config_path: String, mods_dir: String, source: String) -> Result<Option<String>, String> {
    let done = blocking(move || {
        let source = Path::new(&source);
        let mods = Path::new(&mods_dir);
        // Yalnız kimlik verilirse yeni inen modun klasörüdür.
        let dir = if source.is_absolute() { source.to_path_buf() } else { mods.join(source) };
        if !dir.is_dir() {
            return Ok(None);
        }
        move_from_mods(&owned_folder(mods, &dir.to_string_lossy())?, &folder(&config_path)?, &to_trash)
    })
    .await;
    crate::invalidate_scan_cache();
    done
}

#[tauri::command]
pub async fn scenario_delete(config_path: String, path: String) -> Result<(), String> {
    blocking(move || to_trash(&owned_file(&folder(&config_path)?, &path)?)).await
}

/// Yalnız `Scenarios` klasörünün doğrudan içindeki senaryo dosyaları.
pub(crate) fn owned_file(folder: &Path, path: &str) -> Result<PathBuf, String> {
    let path = PathBuf::from(path);
    let same = path.parent().and_then(|p| p.canonicalize().ok()).is_some_and(|p| folder.canonicalize().is_ok_and(|f| f == p));
    if same && is_scenario(&path) { Ok(path) } else { Err(format!("Scenarios klasöründe değil: {}", path.display())) }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text(name: &str, id: &str, extra: &str) -> String {
        format!("\u{feff}<savedscenario><meta><gameVersion>1.4.3901 rev238</gameVersion><modIds><li>Core</li><li>818773962</li><li>A.B</li><li>EskiKlasor</li></modIds>\
            <modSteamIds><li>0</li><li>0</li><li>2009463077</li></modSteamIds><modNames><li>Core</li><li>HugsLib</li><li>A &amp; B</li><li>Eski</li></modNames></meta>\
            <scenario><name>{name}</name><summary>Özet</summary><publishedFileId>{id}</publishedFileId><parts><li><def>X</def><name>iç</name></li></parts>{extra}</scenario></savedscenario>")
    }

    #[test]
    fn reads_scenarios_of_old_and_new_games() {
        let s = parse(&text("Ölü Ordusu", "1572351734", "")).unwrap();
        assert_eq!((s.name.as_str(), s.workshop_id.as_str(), s.game_version.as_str()), ("Ölü Ordusu", "1572351734", "1.4.3901 rev238"));
        let mods: Vec<_> = s.mods.iter().map(|m| (m.package_id.as_str(), m.workshop_id.as_str(), m.name.as_str())).collect();
        assert_eq!(mods, [("ludeon.rimworld", "", "Core"), ("", "818773962", "HugsLib"), ("a.b", "2009463077", "A & B"), ("", "", "Eski")]);
        assert!(parse("<ModMetaData><name>x</name></ModMetaData>").is_err());
    }

    #[test]
    fn moves_scenarios_out_of_the_mods_folder() {
        let root = std::env::temp_dir().join(format!("rimui_scenarios_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let (mods, target) = (root.join("Mods"), root.join("Save/Scenarios"));
        let config = root.join("Save/Config/ModsConfig.xml");
        std::fs::create_dir_all(config.parent().unwrap()).unwrap();
        assert_eq!(folder(&config.to_string_lossy()).unwrap(), target);
        assert!(folder("/x/y/baska.xml").is_err());
        let discard = |p: &Path| if p.is_dir() { std::fs::remove_dir_all(p) } else { std::fs::remove_file(p) }.map_err(|e| e.to_string());
        let put = |dir: &str, body: &str| {
            std::fs::create_dir_all(mods.join(dir)).unwrap();
            std::fs::write(mods.join(dir).join("Ordu.rsc"), body).unwrap();
        };
        // Senaryo taşıyan gerçek mod, senaryo klasörü sayılmaz.
        put("mod", &text("Mod", "0", ""));
        std::fs::create_dir_all(mods.join("mod/About")).unwrap();
        std::fs::write(mods.join("mod/About/About.xml"), "<ModMetaData/>").unwrap();
        put("1572351734", &text("Ordu", "1572351734", ""));
        assert_eq!(list(&target, &mods).iter().map(|s| (s.name.as_str(), s.placed)).collect::<Vec<_>>(), [("Ordu", false)]);
        assert_eq!(move_from_mods(&mods.join("mod"), &target, &discard).unwrap(), None);
        assert_eq!(move_from_mods(&mods.join("1572351734"), &target, &discard).unwrap().as_deref(), Some("Ordu"));
        assert!(!mods.join("1572351734").exists() && mods.join("mod").exists());
        // Güncellenen öğe eskisinin yerine geçer, adı aynı olan başka senaryo ayrı durur.
        put("1572351734", &text("Ordu", "1572351734", "<a/>"));
        move_from_mods(&mods.join("1572351734"), &target, &discard).unwrap();
        put("baska", &text("Ordu", "2222222222", ""));
        move_from_mods(&mods.join("baska"), &target, &discard).unwrap();
        let files: Vec<_> = files_in(&target, 0).iter().map(|p| folder_name(p)).collect();
        assert_eq!(files, ["Ordu (2).rsc", "Ordu.rsc"]);
        assert!(owned_file(&target, &target.join("Ordu.rsc").to_string_lossy()).is_ok());
        assert!(owned_file(&target, &mods.join("mod/Ordu.rsc").to_string_lossy()).is_err());
        std::fs::remove_dir_all(&root).unwrap();
    }
}
