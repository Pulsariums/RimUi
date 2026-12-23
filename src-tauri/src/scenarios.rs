//! Senaryolar (.rsc). Arayüzde mod gibi durur ama oyunun mod listesine yazılmaz: oyun onları kayıtların
//! yanındaki `Scenarios` klasöründen okur. Aktif senaryo orada, pasif olan RimUI'nin deposunda bekler;
//! Mods klasöründe kalanı oyun her açılışta bozuk mod sayar.

use crate::library::{blocking, folder_name, has_about, modified_ms, to_trash};
use quick_xml::events::Event;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::path::{Path, PathBuf};

const MAX_BYTES: u64 = 16 * 1024 * 1024;
pub(crate) const ID_PREFIX: &str = "rimui.scenario.";
type Discard<'a> = &'a dyn Fn(&Path) -> Result<(), String>;

#[derive(Serialize, Clone, Debug, Default)]
pub struct Scenario {
    pub id: String,
    pub path: String,
    pub name: String,
    pub summary: String,
    pub description: String,
    pub game_version: String,
    pub workshop_id: String,
    pub modified_ms: u64,
    /// Oyunun klasöründe mi?
    pub active: bool,
    /// Kullandığı içeriklerin adları.
    #[serde(skip)]
    uses: BTreeSet<String>,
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

pub(crate) struct Folders {
    /// `…/Config/ModsConfig.xml` → `…/Scenarios`.
    game: PathBuf,
    store: PathBuf,
}

pub(crate) fn folders(config_path: &str) -> Result<Folders, String> {
    let config = Path::new(config_path);
    let named = config.file_name().is_some_and(|n| n.eq_ignore_ascii_case("ModsConfig.xml"));
    let game = config
        .parent()
        .and_then(Path::parent)
        .filter(|root| named && root.is_absolute() && root.is_dir())
        .map(|root| root.join("Scenarios"))
        .ok_or_else(|| format!("Oyunun ayar klasörü bulunamadı: {config_path}"))?;
    let store = crate::steamcmd::managed_steamcmd_dir()
        .and_then(|d| d.parent().map(|p| p.join("scenarios")))
        .ok_or("Uygulama klasörü bulunamadı")?;
    Ok(Folders { game, store })
}

/// Senaryo parçalarının içerik adı taşıyan alanları.
const DEF_TAGS: [&str; 22] = [
    "def", "thingDef", "stuff", "trait", "hediff", "project", "incident", "gameCondition", "stat", "need", "animalKind", "kindDef",
    "pawnKind", "xenotype", "xenotypeDef", "factionDef", "faction", "gene", "ability", "abilityDef", "weather", "terrain",
];

fn parse(text: &str) -> Result<Scenario, String> {
    let mut reader = quick_xml::Reader::from_str(text.trim_start_matches('\u{feff}'));
    reader.trim_text(true);
    let mut scenario = Scenario::default();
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
                    ["savedscenario", "scenario", "name"] => scenario.name = text,
                    ["savedscenario", "scenario", "summary"] => scenario.summary = text,
                    ["savedscenario", "scenario", "description"] => scenario.description = text,
                    ["savedscenario", "scenario", "publishedFileId"] => scenario.workshop_id = text,
                    ["savedscenario", "scenario", .., tag] if DEF_TAGS.contains(&tag) => {
                        let is_name = text.starts_with(|c: char| c.is_ascii_alphabetic()) && text.bytes().all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b));
                        if is_name && text != "null" {
                            scenario.uses.insert(text);
                        }
                    }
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
    Ok(scenario)
}

/// Kimlik herkeste aynı çıkar: Atölye numarası, yoksa dosya adı. Preset'ler bununla paylaşılır.
fn id_of(workshop_id: &str, path: &Path) -> String {
    if !workshop_id.is_empty() {
        return format!("{ID_PREFIX}{workshop_id}");
    }
    let stem = path.file_stem().unwrap_or_default().to_string_lossy().to_lowercase();
    // FNV-1a: sonucu Rust sürümüne bağlı olmayan, kalıcı bir özet.
    let hash = stem.bytes().fold(0xcbf2_9ce4_8422_2325_u64, |h, b| (h ^ u64::from(b)).wrapping_mul(0x0100_0000_01b3));
    format!("{ID_PREFIX}x{hash:016x}")
}

fn read(path: &Path, active: bool) -> Result<Scenario, String> {
    if path.metadata().map_err(|e| e.to_string())?.len() > MAX_BYTES {
        return Err("Dosya çok büyük".into());
    }
    let bytes = std::fs::read(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let mut scenario = parse(&String::from_utf8_lossy(&bytes))?;
    scenario.id = id_of(&scenario.workshop_id, path);
    scenario.path = path.to_string_lossy().into_owned();
    scenario.modified_ms = modified_ms(path);
    scenario.active = active;
    Ok(scenario)
}

fn all(folders: &Folders) -> Vec<Scenario> {
    let mut seen = HashSet::new();
    [(&folders.game, true), (&folders.store, false)]
        .into_iter()
        .flat_map(|(dir, active)| files_in(dir, 0).into_iter().map(move |p| (p, active)))
        .filter_map(|(p, active)| read(&p, active).map_err(|e| eprintln!("[scenarios] {}: {e}", p.display())).ok())
        // Aynı senaryo iki klasördeyse oyunun gördüğü geçerlidir.
        .filter(|s| seen.insert(s.id.clone()))
        .collect()
}

fn free_path(dir: &Path, stem: &str) -> PathBuf {
    let name = |n: u32| dir.join(if n == 1 { format!("{stem}.rsc") } else { format!("{stem} ({n}).rsc") });
    (1..).map(name).find(|p| !p.exists()).expect("sonsuz dizi")
}

fn stem_of(path: &Path) -> String {
    path.file_stem().unwrap_or_default().to_string_lossy().into_owned()
}

#[derive(PartialEq, Debug)]
pub(crate) enum Added {
    New,
    Same,
    /// Aynı senaryonun başka hâli var; `replace` istenmeden dokunulmaz.
    Exists,
}

/// Dosyayı depoya kopyalar; kuruluysa kurulu olanın yerine. Adını da döndürür.
pub(crate) fn add(file: &Path, folders: &Folders, replace: bool, discard: Discard) -> Result<(Added, String), String> {
    let new = read(file, false)?;
    let bytes = std::fs::read(file).map_err(|e| e.to_string())?;
    let old = all(folders).into_iter().find(|s| s.id == new.id).map(|s| PathBuf::from(s.path));
    if old.as_ref().is_some_and(|p| std::fs::read(p).is_ok_and(|b| b == bytes)) {
        return Ok((Added::Same, new.name));
    }
    if old.is_some() && !replace {
        return Ok((Added::Exists, new.name));
    }
    let target = old.clone().unwrap_or_else(|| free_path(&folders.store, &stem_of(file)));
    let dir = target.parent().ok_or("Hedef klasör yok")?;
    std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    let part = dir.join(format!(".rimui-{}.part", std::process::id()));
    let done = std::fs::write(&part, &bytes).map_err(|e| format!("{}: {e}", part.display())).and_then(|()| {
        old.as_deref().map_or(Ok(()), discard)?;
        std::fs::rename(&part, &target).map_err(|e| e.to_string())
    });
    if done.is_err() {
        let _ = std::fs::remove_file(&part);
    }
    done.map(|()| (Added::New, new.name))
}

/// Mods klasöründeki senaryo klasörlerini depoya alır (Atölye indirmeleri oraya iner).
fn collect_from_mods(mods_dir: &Path, folders: &Folders, discard: Discard) {
    for dir in std::fs::read_dir(mods_dir).into_iter().flatten().flatten().map(|e| e.path()) {
        if !dir.is_dir() || folder_name(&dir).starts_with('.') {
            continue;
        }
        let files = files_in(&dir, 0);
        // Yalnız senaryo taşıyan klasör alınır; yanında başka klasör varsa ne olduğu bilinmez.
        let only = std::fs::read_dir(&dir).into_iter().flatten().flatten().all(|e| e.path().is_file());
        if files.is_empty() || !only {
            continue;
        }
        let done = files.iter().try_for_each(|f| {
            // Aynı Atölye öğesi güncellemedir; aynı adlı başka senaryonun üstüne yazılmaz.
            let update = read(f, false).is_ok_and(|s| !s.workshop_id.is_empty());
            match add(f, folders, update, discard)? {
                (Added::Exists, name) => Err(format!("{name}: aynı adlı başka bir senaryo var")),
                _ => Ok(()),
            }
        });
        if let Err(e) = done.and_then(|()| discard(&dir)) {
            eprintln!("[scenarios] {}: {e}", dir.display());
        }
    }
}

fn move_to(path: &Path, dir: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    let target = free_path(dir, &stem_of(path));
    if std::fs::rename(path, &target).is_ok() {
        return Ok(());
    }
    // Farklı sürücüye taşıma: kopya tamamlanmadan aslı silinmez.
    std::fs::copy(path, &target).and_then(|_| std::fs::remove_file(path)).map_err(|e| format!("{}: {e}", path.display()))
}

fn apply(folders: &Folders, ids: &[String]) -> Result<(), String> {
    let errors: Vec<String> = all(folders)
        .into_iter()
        .filter(|s| s.active != ids.contains(&s.id))
        .filter_map(|s| move_to(Path::new(&s.path), if s.active { &folders.store } else { &folders.game }).err())
        .collect();
    if errors.is_empty() { Ok(()) } else { Err(errors.join("\n")) }
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
pub struct Content {
    /// Oyunda da kurulu modlarda da olmayan içerikler.
    pub missing: Vec<String>,
    /// Moddan gelen her içerik için onu tanımlayan modlar.
    pub needs: Vec<Vec<String>>,
}

/// Oyunun başka bir tanımdan kendi ürettiği içerikler; XML'de asıl tanımın adı yazar.
const GENERATED: [&str; 7] = ["Meat_", "Corpse_", "Techprint_", "Neurotrainer_", "Psytrainer_", "Blueprint_", "Frame_"];

fn defined_in(dir: &Path, wanted: &HashSet<&str>, def_name: &regex::bytes::Regex, found: &mut HashSet<String>) {
    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let Ok(kind) = entry.file_type() else { continue };
        let path = entry.path();
        if kind.is_dir() {
            defined_in(&path, wanted, def_name, found);
        } else if path.extension().is_some_and(|e| e.eq_ignore_ascii_case("xml")) {
            let Ok(data) = std::fs::read(&path) else { continue };
            for cap in def_name.captures_iter(&data) {
                if let Some(name) = std::str::from_utf8(&cap[1]).ok().filter(|n| wanted.contains(n)) {
                    found.insert(name.to_string());
                }
            }
        }
    }
}

/// `mods`: (paket kimliği, klasör). Resmî içerikte bulunan ad için modlara bakılmaz.
fn content(scenarios: &[Scenario], official: &[PathBuf], mods: &[(String, PathBuf)]) -> HashMap<String, Content> {
    let source = |name: &str| GENERATED.iter().find_map(|p| name.strip_prefix(p)).unwrap_or(name).to_string();
    let uses: Vec<(String, Vec<(String, String)>)> =
        scenarios.iter().map(|s| (s.id.clone(), s.uses.iter().map(|u| (u.clone(), source(u))).collect())).collect();
    let def_name = regex::bytes::Regex::new(r"<defName>\s*([A-Za-z0-9_\-]+)\s*</defName>").expect("sabit desen");
    let mut left: HashSet<&str> = uses.iter().flat_map(|(_, u)| u.iter().flat_map(|(name, base)| [name.as_str(), base.as_str()])).collect();
    let mut game = HashSet::new();
    for dir in official {
        defined_in(dir, &left, &def_name, &mut game);
    }
    left.retain(|n| !game.contains(*n));
    let mut owners: BTreeMap<String, Vec<String>> = BTreeMap::new();
    if !left.is_empty() {
        for (id, dir) in mods {
            let mut found = HashSet::new();
            defined_in(dir, &left, &def_name, &mut found);
            for name in found {
                owners.entry(name).or_default().push(id.clone());
            }
        }
    }
    uses.iter()
        .map(|(id, names)| {
            let mut result = Content::default();
            for (name, base) in names.iter().filter(|(n, b)| !game.contains(n) && !game.contains(b)) {
                match owners.get(name).or_else(|| owners.get(base)) {
                    Some(mods) if !result.needs.contains(mods) => result.needs.push(mods.clone()),
                    Some(_) => {}
                    None => result.missing.push(name.clone()),
                }
            }
            (id.clone(), result)
        })
        .collect()
}

#[derive(Serialize, Deserialize)]
struct SavedContent {
    stamp: u64,
    content: HashMap<String, Content>,
}

/// Bütün modların XML'i okunur; senaryolar ve modlar değişmedikçe son sonuç geçerlidir.
fn cached_content(folders: &Folders, mods_dir: &Path) -> Result<HashMap<String, Content>, String> {
    let data = mods_dir.parent().map(|p| p.join("Data")).filter(|d| d.join("Core").is_dir());
    let scenarios = all(folders);
    // Oyunun kendi içeriği okunamıyorsa her şey eksik görünürdü.
    let Some(data) = data.filter(|_| !scenarios.is_empty()) else { return Ok(HashMap::new()) };
    let installed = crate::library::list(mods_dir)?;
    let mut hasher = DefaultHasher::new();
    scenarios.iter().for_each(|s| (&s.id, s.modified_ms).hash(&mut hasher));
    installed.iter().for_each(|m| (&m.path, m.modified_ms).hash(&mut hasher));
    modified_ms(&data).hash(&mut hasher);
    let stamp = hasher.finish();
    let cache = folders.store.with_file_name("scenario-content.json");
    if let Some(saved) = std::fs::read(&cache).ok().and_then(|b| serde_json::from_slice::<SavedContent>(&b).ok()).filter(|s| s.stamp == stamp) {
        return Ok(saved.content);
    }
    let (official, mods): (Vec<_>, Vec<_>) =
        installed.into_iter().filter(|m| !m.package_id.is_empty()).map(|m| (m.package_id, PathBuf::from(m.path))).partition(|(id, _)| id.starts_with("ludeon."));
    let official: Vec<PathBuf> = std::iter::once(data).chain(official.into_iter().map(|(_, dir)| dir)).collect();
    let content = content(&scenarios, &official, &mods);
    if let Ok(json) = serde_json::to_vec(&SavedContent { stamp, content: content.clone() }) {
        let _ = std::fs::create_dir_all(&folders.store).and_then(|()| std::fs::write(&cache, json));
    }
    Ok(content)
}

/// Bütün senaryolar; Mods klasöründe kalanlar önce depoya alınır.
#[tauri::command]
pub async fn scenario_list(config_path: String, mods_dir: String) -> Result<Vec<Scenario>, String> {
    blocking(move || {
        static ONE: std::sync::Mutex<()> = std::sync::Mutex::new(());
        // İki pencere aynı anda sorarsa aynı klasör iki kez taşınmasın.
        let _guard = ONE.lock().unwrap_or_else(|e| e.into_inner());
        let folders = folders(&config_path)?;
        collect_from_mods(Path::new(&mods_dir), &folders, &to_trash);
        Ok(all(&folders))
    })
    .await
}

/// Yalnız `ids` oyunda görünür; diğerleri depoya döner.
#[tauri::command]
pub async fn scenario_apply(config_path: String, ids: Vec<String>) -> Result<(), String> {
    blocking(move || apply(&folders(&config_path)?, &ids)).await
}

#[tauri::command]
pub async fn scenario_content(config_path: String, mods_dir: String) -> Result<HashMap<String, Content>, String> {
    blocking(move || cached_content(&folders(&config_path)?, Path::new(&mods_dir))).await
}

/// Çöp kutusuna taşır; taşınamayanları (yol, neden) olarak döndürür.
#[tauri::command]
pub async fn scenario_delete(config_path: String, paths: Vec<String>) -> Result<Vec<(String, String)>, String> {
    blocking(move || {
        let folders = folders(&config_path)?;
        Ok(paths.into_iter().filter_map(|p| owned_file(&folders, &p).and_then(|f| to_trash(&f)).err().map(|e| (p, e))).collect())
    })
    .await
}

/// Senaryoları `beside` dosyasının yanına kopyalar; aynı adlı dosyanın üstüne yazmaz.
#[tauri::command]
pub async fn scenario_copy(config_path: String, paths: Vec<String>, beside: String) -> Result<(), String> {
    blocking(move || {
        let folders = folders(&config_path)?;
        let dir = Path::new(&beside).parent().filter(|d| d.is_absolute() && d.is_dir()).ok_or("Klasör bulunamadı")?;
        for path in &paths {
            let file = owned_file(&folders, path)?;
            let bytes = std::fs::read(&file).map_err(|e| e.to_string())?;
            let same = dir.join(folder_name(&file));
            if !std::fs::read(&same).is_ok_and(|b| b == bytes) {
                std::fs::write(free_path(dir, &stem_of(&file)), bytes).map_err(|e| e.to_string())?;
            }
        }
        Ok(())
    })
    .await
}

/// Yalnız iki senaryo klasörünün doğrudan içindeki dosyalar.
pub(crate) fn owned_file(folders: &Folders, path: &str) -> Result<PathBuf, String> {
    let path = PathBuf::from(path);
    let parent = path.parent().and_then(|p| p.canonicalize().ok());
    let owned = [&folders.game, &folders.store].iter().any(|f| f.canonicalize().is_ok_and(|f| Some(f) == parent));
    if owned && is_scenario(&path) { Ok(path) } else { Err(format!("Senaryo klasöründe değil: {}", path.display())) }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub(crate) fn text(name: &str, id: &str, extra: &str) -> String {
        format!("\u{feff}<savedscenario><meta><gameVersion>1.4.3901 rev238</gameVersion><modIds><li>Core</li></modIds></meta>\
            <scenario><name>{name}</name><summary>Özet &amp; not</summary><publishedFileId>{id}</publishedFileId>\
            <playerFaction><def>PlayerFaction</def></playerFaction><parts><li Class=\"X\"><def>ForcedTrait</def><trait>Lich</trait><degree>0</degree></li>\
            <li><thingDef>Meat_Human</thingDef><stuff>null</stuff></li>{extra}</parts></scenario></savedscenario>")
    }

    fn discard(p: &Path) -> Result<(), String> {
        if p.is_dir() { std::fs::remove_dir_all(p) } else { std::fs::remove_file(p) }.map_err(|e| e.to_string())
    }

    fn temp(name: &str) -> (PathBuf, Folders) {
        let root = std::env::temp_dir().join(format!("rimui_scenarios_{name}_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("Mods")).unwrap();
        let folders = Folders { game: root.join("Save/Scenarios"), store: root.join("store") };
        (root, folders)
    }

    #[test]
    fn reads_what_a_scenario_really_uses() {
        let s = parse(&text("Ölü Ordusu", "1572351734", "")).unwrap();
        assert_eq!((s.name.as_str(), s.summary.as_str(), s.workshop_id.as_str()), ("Ölü Ordusu", "Özet & not", "1572351734"));
        assert_eq!(s.uses.iter().map(String::as_str).collect::<Vec<_>>(), ["ForcedTrait", "Lich", "Meat_Human", "PlayerFaction"]);
        assert!(parse("<ModMetaData><name>x</name></ModMetaData>").is_err());
        assert_eq!(id_of("", Path::new("/a/Ordu.rsc")), id_of("", Path::new("/b/ordu.rsc")));
        assert!(folders("/x/y/baska.xml").is_err());
    }

    #[test]
    fn activates_like_a_mod_and_updates_in_place() {
        let (root, f) = temp("flow");
        let mods = root.join("Mods");
        let put = |dir: &str, name: &str, body: &str| {
            std::fs::create_dir_all(mods.join(dir)).unwrap();
            std::fs::write(mods.join(dir).join(name), body).unwrap();
        };
        put("mod", "Ordu.rsc", &text("Mod", "0", ""));
        std::fs::create_dir_all(mods.join("mod/About")).unwrap();
        std::fs::write(mods.join("mod/About/About.xml"), "<ModMetaData/>").unwrap();
        put("1572351734", "Ordu.rsc", &text("Ordu", "1572351734", ""));
        collect_from_mods(&mods, &f, &discard);
        assert!(!mods.join("1572351734").exists() && mods.join("mod").exists());
        let id = format!("{ID_PREFIX}1572351734");
        let states = || all(&f).iter().map(|s| (s.id.clone(), s.active)).collect::<Vec<_>>();
        assert_eq!(states(), [(id.clone(), false)]);
        apply(&f, std::slice::from_ref(&id)).unwrap();
        assert_eq!(states(), [(id.clone(), true)]);
        // Güncelleme aktif olanın yerine geçer.
        put("1572351734", "Ordu.rsc", &text("Ordu 2", "1572351734", ""));
        collect_from_mods(&mods, &f, &discard);
        assert_eq!((all(&f)[0].name.as_str(), all(&f).len(), all(&f)[0].active), ("Ordu 2", 1, true));
        // Kullanıcının kendi senaryosu sorulmadan değişmez.
        let own = root.join("Benim.rsc");
        std::fs::write(&own, text("Benim", "0", "")).unwrap();
        assert_eq!(add(&own, &f, false, &discard).unwrap().0, Added::New);
        assert_eq!(add(&own, &f, false, &discard).unwrap().0, Added::Same);
        std::fs::write(&own, text("Benim", "0", "<a/>")).unwrap();
        assert_eq!(add(&own, &f, false, &discard).unwrap().0, Added::Exists);
        assert_eq!(add(&own, &f, true, &discard).unwrap().0, Added::New);
        assert_eq!(all(&f).len(), 2);
        apply(&f, &[]).unwrap();
        assert!(all(&f).iter().all(|s| !s.active));
        assert!(owned_file(&f, &f.store.join("Ordu.rsc").to_string_lossy()).is_ok());
        assert!(owned_file(&f, &mods.join("mod/Ordu.rsc").to_string_lossy()).is_err());
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn finds_the_mods_a_scenario_needs() {
        let (root, _) = temp("content");
        let def = |dir: &str, names: &[&str]| {
            std::fs::create_dir_all(root.join(dir).join("Defs")).unwrap();
            let body: String = names.iter().map(|n| format!("<X><defName> {n} </defName></X>")).collect();
            std::fs::write(root.join(dir).join("Defs/a.xml"), body).unwrap();
            root.join(dir)
        };
        let core = def("Core", &["PlayerFaction", "ForcedTrait", "Human"]);
        let magic = def("magic", &["Lich", "Human"]);
        let mut s = parse(&text("A", "11111111", "<li><thingDef>Yok</thingDef></li>")).unwrap();
        s.id = "a".into();
        let found = content(&[s], &[core], &[("a.magic".into(), magic)]);
        assert_eq!(found["a"], Content { missing: vec!["Yok".into()], needs: vec![vec!["a.magic".into()]] });
        std::fs::remove_dir_all(&root).unwrap();
    }
}
