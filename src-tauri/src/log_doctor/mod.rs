//! Hata kaydı çözümleyici: kayıttaki hataları türlere ayırır ve sorumlu modu bulur.
//!
//! Eşleme kanıta dayanır; sırasıyla: hatadaki dosya yolu, `[Mod Adı]` ön eki, yığındaki
//! sınıfı tanımlayan DLL ve eksik içeriği isteyen XML. Kanıt yoksa mod adı verilmez.

mod dotnet;
pub mod memory;
pub mod reports;

use regex::Regex;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};

const MAX_ISSUES: usize = 200;
const MAX_STACK_LINES: usize = 60;
const MAX_FILE_BYTES: u64 = 64 * 1024 * 1024;
/// Aynı sınıfı bundan çok mod tanımlıyorsa ortak kütüphanedir; suçlu gösterilmez.
const MAX_SHARED_TYPE: usize = 2;

/// Oyunun, motorun ve ortak kütüphanelerin kök ad alanları.
const GAME_NAMESPACES: [&str; 27] = [
    "Verse", "RimWorld", "Waylith", "RimWorldWaylith", "PrepatcherCompat", "UnityStubs", "Brutal", "UnityEngine", "UnityEngineInternal", "Unity", "System", "Mono", "MonoMod", "HarmonyLib",
    "Harmony", "HarmonyMod", "Ludeon", "LudeonTK", "Steamworks", "Microsoft", "TMPro", "NVorbis", "NAudio",
    "DelaunatorSharp", "KTrie", "Iced", "RuntimeAudioClipLoader",
];

/// Önem sırasıyla (küçük olan önce gösterilir).
#[derive(serde::Serialize, Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    /// Oyun yüklenemedi ve mod listesini sıfırladı.
    ModsReset,
    Memory,
    Disk,
    Graphics,
    NativeCrash,
    /// Bir modun içindeki eski `0Harmony.dll`, Harmony modununkinden önce yüklenmiş.
    OldHarmony,
    /// Modun ana sınıfı kurulamadı; bir parçası değil kendisi çalışmaz.
    ModDead,
    /// Mod oyunun daha yeni bir sürümü için derlenmiş (RimWorld 1.7 .NET 10 kullanır, öncesi Mono).
    NewerGame,
    /// Mod bu oyun sürümünün kodunu bulamıyor.
    Outdated,
    MissingLibrary,
    /// Aynı mod iki klasörde kurulu; oyun birini yok sayar.
    Duplicate,
    /// About.xml bozuk: oyun modu yüklemez.
    BadAbout,
    Startup,
    /// Kimlikte oyunun kabul etmediği harf var; oyun uyarır ama modu yükler.
    OddId,
    /// İçerik DLC'nin dosyalarında tanımlı ama oyun yüklememiş.
    DlcBlocked,
    /// Resmî DLC'nin dosyaları eksik veya oyunun sürümüne uymuyor.
    DlcFiles,
    Patch,
    Xml,
    MissingContent,
    Runtime,
    /// Kayıt dosyası artık olmayan içeriği istiyor.
    Save,
    Texture,
    /// Oyunu etkilemeyen, modun yapımcısını ilgilendiren About.xml uyarıları.
    AboutNote,
}

impl Kind {
    fn weight(self) -> u32 {
        match self {
            Kind::ModsReset | Kind::Memory | Kind::Disk | Kind::Graphics | Kind::NativeCrash => 100,
            Kind::OldHarmony | Kind::ModDead | Kind::NewerGame | Kind::Outdated | Kind::MissingLibrary | Kind::Startup | Kind::Duplicate | Kind::BadAbout | Kind::DlcFiles | Kind::DlcBlocked => 40,
            Kind::Runtime | Kind::Patch | Kind::Xml => 12,
            Kind::MissingContent => 6,
            Kind::Save | Kind::Texture | Kind::AboutNote | Kind::OddId => 1,
        }
    }
}

#[derive(serde::Deserialize, Clone, Debug)]
pub struct ModRef {
    pub package_id: String,
    pub name: String,
    pub dir_path: String,
    /// Şu anki listede açık mı?
    #[serde(default)]
    pub active: bool,
}

#[derive(serde::Serialize, Clone, Debug)]
pub struct Issue {
    pub kind: Kind,
    pub message: String,
    pub detail: String,
    pub count: u32,
    /// Sorumlu modların paket kimlikleri.
    pub mods: Vec<String>,
    /// Sahibi bulunamayan hatanın başladığı oyun ve ondan önce değişen modlar.
    pub since: Option<Since>,
}

#[derive(serde::Serialize, Clone, Debug, PartialEq)]
pub struct Since {
    pub modified_ms: u64,
    pub mods: Vec<String>,
}

/// Hatanın kayıttan kayda değişmeyen yüzü: sayılar ve adresler oturuma özgüdür.
fn signature(message: &str, digits: &Regex) -> String {
    digits.replace_all(message, "#").into_owned()
}

fn has_error(text: &str, message: &str, digits: &Regex) -> bool {
    let wanted = signature(message, digits);
    let start = message.find(|c: char| c.is_ascii_digit()).map_or(message, |i| &message[..i]);
    text.lines().any(|l| l.starts_with(start) && signature(&l.trim_end().chars().take(400).collect::<String>(), digits) == wanted)
}

/// Kaç eski oyuna bakılır; her biri açılıp okunur.
const LOOK_BACK: usize = 30;

/// Sahibi bilinmeyen hataların ilk çıktığı oyunu bulur: kayıtlarda geriye gidilir, hatasız ilk oyundan
/// sonra eklenen veya güncellenen modlar şüphelidir.
fn find_start(issues: &mut [Issue], report: &reports::Report, mods: &[ModRef]) {
    let digits = Patterns::new().digits;
    // Hatanın görüldüğü en eski oyun henüz `newer`; hatasız bir oyuna rastlanınca aranmaz.
    let mut open: Vec<&mut Issue> = issues.iter_mut().filter(|i| i.mods.is_empty() && i.kind.weight() > 1).collect();
    let mut newer = report.clone();
    for older in reports::sessions().into_iter().filter(|r| r.modified_ms < report.modified_ms).take(LOOK_BACK) {
        if open.is_empty() {
            return;
        }
        let Ok((text, _)) = reports::read(Path::new(&older.id)) else { return };
        let (seen, started): (Vec<_>, Vec<_>) = open.into_iter().partition(|i| has_error(&text, &i.message, &digits));
        if !started.is_empty() {
            let since = changed_mods(&older, &newer, mods).map(|mods| Since { modified_ms: newer.modified_ms, mods });
            started.into_iter().for_each(|i| i.since = since.clone());
        }
        open = seen;
        newer = older;
    }
}

/// `after` oyununda olup `before` oyununda olmayan veya ikisinin arasında yenilenen modlar.
fn changed_mods(before: &reports::Report, after: &reports::Report, mods: &[ModRef]) -> Option<Vec<String>> {
    let (old, new) = (reports::mods_of(before)?, reports::mods_of(after)?);
    let renewed = |id: &String| {
        mods.iter()
            .filter(|m| m.package_id.eq_ignore_ascii_case(id))
            .any(|m| (before.modified_ms..after.modified_ms).contains(&crate::library::modified_ms(Path::new(&m.dir_path))))
    };
    Some(new.into_iter().filter(|id| !old.contains(id) || renewed(id)).collect())
}

#[derive(serde::Serialize, Clone, Debug)]
pub struct Suspect {
    /// Paket kimliği; mod kurulu değilse koddaki kök ad alanı.
    pub id: String,
    pub name: String,
    pub installed: bool,
    pub score: u32,
    pub kinds: Vec<Kind>,
    pub count: u32,
}

#[derive(serde::Serialize, Clone, Debug)]
pub struct Analysis {
    pub game_version: Option<String>,
    pub truncated: bool,
    pub suspects: Vec<Suspect>,
    pub issues: Vec<Issue>,
}

fn classify(line: &str) -> Option<Kind> {
    let has = |needles: &[&str]| needles.iter().any(|n| line.contains(n));
    if line.starts_with(char::is_whitespace) || line.starts_with("at ") || line.starts_with("- ") || line.starts_with("---") {
        return None;
    }
    if line.starts_with("Tried loading mod with the same packageId multiple times") {
        return Some(Kind::Duplicate);
    }
    if line.starts_with("Mod ") {
        if has(&["is missing packageId in About.xml"]) {
            return Some(Kind::BadAbout);
        }
        if has(&["<packageId>"]) && has(&["is not in valid format"]) {
            return Some(Kind::OddId);
        }
        if has(&[
            // Data dışındaki DLC'ler için yazılır; oyun onları Mods klasöründen de yükler.
            "contains word \"Ludeon\"",
            "is missing supported versions list", "with empty display name", "targetVersion field is obsolete",
            "needs to have <downloadUrl>",
        ]) {
            return Some(Kind::AboutNote);
        }
    }
    if has(&["Resetting mods config"]) {
        return Some(Kind::ModsReset);
    }
    if has(&["Out of memory", "Could not allocate memory", "OutOfMemoryException", "out of memory!", "Insufficient memory to continue", "OutOfDeviceMemory", "memory refused a "]) {
        return Some(Kind::Memory);
    }
    if has(&["Disk full", "not enough space on the disk", "No space left on device"]) {
        return Some(Kind::Disk);
    }
    if has(&["DXGI_ERROR_DEVICE", "device removed", "Device removed", "Failed to present D3D11", "D3D error was 80070005", "D3D error was 887a", "VK_ERROR_", "VkResultError"]) {
        return Some(Kind::Graphics);
    }
    if line.starts_with("Crash!!!") || line.starts_with("== Exception ==") || has(&["Native Crash Reporting", "Caught fatal signal", "Unhandled Exception: 0x", "caused an Access Violation"]) {
        return Some(Kind::NativeCrash);
    }
    if has(&["Could not load file or assembly"]) {
        return Some(Kind::MissingLibrary);
    }
    if has(&["TypeLoadException", "MissingMethodException", "MissingFieldException", "MissingMemberException", "TypeLoadException getting types"])
        || has(&["changes Waylith doesn't support"])
        || line.starts_with("Field injection: ")
        || (line.starts_with("Type ") && line.contains(" is not a Def type or could not be found"))
    {
        return Some(Kind::Outdated);
    }
    if has(&["Error in static constructor of", "Error while instantiating a mod", "The type initializer for", "encountered an exception while trying to initialize", "Exception while applying prepatch", "StaticConstructorOnStartupUtility.CallAll"]) {
        return Some(Kind::Startup);
    }
    if line.contains("Patch operation") && line.contains("failed") {
        return Some(Kind::Patch);
    }
    if line.starts_with("Could not load reference to ") || line.starts_with("SaveableFromNode exception") {
        return Some(Kind::Save);
    }
    if line.contains("Could not load UnityEngine.") || line.starts_with("Could not load Texture2D at ") || line.starts_with("Failed to find any textures at") {
        return Some(Kind::Texture);
    }
    if has(&["Could not resolve cross-reference", "Could not find type named", "Could not find a type named", "Could not find parent node named"])
        || (line.starts_with("Failed to find ") && line.contains(" named "))
    {
        return Some(Kind::MissingContent);
    }
    if line.starts_with("XML error") || line.starts_with("XML format error") || line.starts_with("XML ")
        || line.starts_with("Exception reading ") || line.contains("doesn't correspond to any field in type") || line.contains("XmlException")
    {
        return Some(Kind::Xml);
    }
    if line.starts_with("Config error in ") {
        return Some(Kind::Xml);
    }
    let exception = line.find("Exception").is_some_and(|i| {
        let after = &line[i + "Exception".len()..];
        after.is_empty() || after.starts_with([':', ' ']) || line.starts_with("Exception")
    });
    (exception || line.starts_with("Error ")).then_some(Kind::Runtime)
}

/// Hata olmayan, her açılışta yazılan satırlar; bir hatanın devamı da değildir.
fn is_noise(line: &str) -> bool {
    line.starts_with("Knowledge data was missing key") || line.starts_with("MatFrom with null sourceTex")
}

/// Kurulu modların kanıt dizini.
struct ModIndex {
    types: HashMap<String, Vec<usize>>,
    assemblies: HashMap<String, Vec<usize>>,
    /// Kök ad alanı → tanımlayan modlar.
    roots: HashMap<String, Vec<usize>>,
    names: HashMap<String, usize>,
    folders: HashMap<String, usize>,
}

fn walk(dir: &Path, extension: &str, depth: u8, visit: &mut dyn FnMut(&Path)) {
    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let Ok(kind) = entry.file_type() else { continue };
        let path = entry.path();
        if kind.is_dir() && depth > 0 {
            walk(&path, extension, depth - 1, visit);
        } else if kind.is_file()
            && path.extension().is_some_and(|e| e.eq_ignore_ascii_case(extension))
            && entry.metadata().is_ok_and(|m| m.len() <= MAX_FILE_BYTES)
        {
            visit(&path);
        }
    }
}

fn push_unique(list: &mut Vec<usize>, value: usize) {
    if !list.contains(&value) {
        list.push(value);
    }
}

impl ModIndex {
    fn new(mods: &[ModRef]) -> Self {
        let mut index = ModIndex {
            types: HashMap::new(),
            assemblies: HashMap::new(),
            roots: HashMap::new(),
            names: HashMap::new(),
            folders: HashMap::new(),
        };
        for (i, m) in mods.iter().enumerate() {
            index.names.insert(m.name.trim().to_lowercase(), i);
            index.names.insert(m.package_id.to_lowercase(), i);
            let dir = Path::new(&m.dir_path);
            if let Some(folder) = dir.file_name() {
                index.folders.insert(folder.to_string_lossy().to_lowercase(), i);
            }
            walk(dir, "dll", 6, &mut |path| {
                if let Some(stem) = path.file_stem() {
                    push_unique(index.assemblies.entry(stem.to_string_lossy().to_lowercase()).or_default(), i);
                }
                for name in std::fs::read(path).ok().and_then(|d| dotnet::defined_types(&d)).unwrap_or_default() {
                    if let Some((root, _)) = name.split_once('.') {
                        push_unique(index.roots.entry(root.to_string()).or_default(), i);
                    }
                    push_unique(index.types.entry(name).or_default(), i);
                }
            });
        }
        index
    }

    /// `Ad.Alani.Sinif.Metot` → sınıfı tanımlayan mod(lar). Sondan kısaltarak en uzun eşleşme aranır.
    fn by_code(&self, token: &str) -> &[usize] {
        // Bazı modlar Harmony, MonoMod veya System sınıflarını kendi DLL'ine gömer; bu onları suçlu yapmaz.
        // Verse ve RimWorld ad alanlarına ise modlar kendi sınıflarını koyar.
        let root = token.split('.').next().unwrap_or_default();
        if GAME_NAMESPACES.contains(&root) && !["Verse", "RimWorld"].contains(&root) {
            return &[];
        }
        let mut name = token;
        loop {
            // Ad alanı olmayan kısa adlar (Main, Mod, Patch…) kanıt sayılmaz.
            if name.contains('.') || name.len() >= 8 {
                if let Some(found) = self.types.get(name) {
                    return if found.len() <= MAX_SHARED_TYPE { found } else { &[] };
                }
            }
            match name.rfind('.') {
                Some(i) => name = &name[..i],
                None => return &[],
            }
        }
    }
}

struct Patterns {
    path: Regex,
    prefix: Regex,
    patch: Regex,
    speaker: Regex,
    def_name: Regex,
    code: Regex,
    frame: Regex,
    assembly: Regex,
    missing: Regex,
    version: Regex,
    duplicate: Regex,
    about: Regex,
    digits: Regex,
    harmony: Regex,
}

impl Patterns {
    fn new() -> Self {
        let re = |p: &str| Regex::new(p).expect("sabit desen");
        Patterns {
            path: re(r#"(?i)(?:[\\/]|_dir\])(?:Mods|294100)[\\/]([^\\/:*?"<>|\r\n]+)"#),
            prefix: re(r"^\[([^\]\r\n]{2,80})\]"),
            speaker: re(r"^(.{2,80}?) (?:encountered an exception while|failed to initialize)"),
            patch: re(r"^\[(.+?)\] Patch operation"),
            def_name: re(r"<defName>\s*([^<\s]+)\s*</defName>"),
            code: re(r"[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)+"),
            frame: re(r"^\s*(?:at |- (?:PRE|POST|TRANS|FINAL)[A-Z]* [^:]+: \S+ )?(?:\(wrapper [^)]*\) )?([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_`]*)+)\S*\s*(?:\(|<)"),
            assembly: re(r"(?i)assembly '?([A-Za-z0-9_.\- ]+?)(?:'|,|:|$)"),
            missing: re(r"(?:named |at )'?([A-Za-z0-9_\-./ ]+?)'?(?: found| \(| in any| while|\.? There|\s*$)"),
            version: re(r"RimWorld (\d+\.\d+\.\d+)"),
            duplicate: re(r"multiple times: (.+?)\. Ignoring"),
            about: re(r"^Mod (.+?) (?:is missing packageId|<packageId>)"),
            digits: re(r"\d+|0x[0-9a-f]+"),
            harmony: re(r"0Harmony, Version=([\d.]+)"),
        }
    }
}

struct Draft {
    issue: Issue,
    suspects: Vec<usize>,
    unknown: Option<String>,
}

/// Hatanın kanıtlarından sorumlu modları bulur; en güçlü kanıt türü yeterlidir.
fn attribute(kind: Kind, block: &[&str], index: &ModIndex, re: &Patterns) -> (Vec<usize>, Option<String>) {
    // Bu türlerde modun adı satırın içinde açıkça yazar.
    let named = match kind {
        // Bellek, disk ve ekran kartı bilgisayara aittir: hatayı gören mod suçlu değildir.
        Kind::AboutNote | Kind::Memory | Kind::Disk | Kind::Graphics | Kind::OldHarmony => return (Vec::new(), None),
        Kind::Duplicate => re.duplicate.captures(block[0]),
        Kind::BadAbout | Kind::OddId => re.about.captures(block[0]),
        _ => None,
    };
    if let Some(name) = named.map(|c| c[1].trim().to_string()) {
        let key = name.to_lowercase();
        return match index.names.get(&key).or_else(|| index.folders.get(&key)) {
            Some(&i) => (vec![i], None),
            None => (Vec::new(), Some(name)),
        };
    }
    let mut found = Vec::new();
    for line in block {
        for cap in re.path.captures_iter(line) {
            if let Some(&i) = index.folders.get(&cap[1].trim().to_lowercase()) {
                push_unique(&mut found, i);
            }
        }
    }
    if found.is_empty() {
        let owner = re.patch.captures(block[0]).or_else(|| re.prefix.captures(block[0])).or_else(|| re.speaker.captures(block[0]));
        if let Some(&i) = owner.as_ref().and_then(|c| index.names.get(&c[1].trim().to_lowercase())) {
            found.push(i);
        } else if kind == Kind::Patch {
            return (found, owner.map(|c| c[1].to_string()));
        }
    }
    if found.is_empty() && matches!(kind, Kind::NewerGame | Kind::Outdated | Kind::MissingLibrary) {
        for cap in re.assembly.captures_iter(block[0]) {
            if let Some(owners) = index.assemblies.get(&cap[1].trim().to_lowercase()).filter(|o| o.len() == 1) {
                push_unique(&mut found, owners[0]);
            }
        }
    }
    if !found.is_empty() {
        return (found, None);
    }
    // Bozuk XML'in içinde adı geçen sınıf suçlu değildir; sahibi defName ile bulunur.
    if kind == Kind::Xml || block[0].contains("<defName>") {
        return (found, None);
    }
    // Yığında yukarıdan aşağı ilk mod kodu hatanın çıktığı yerdir.
    let mut unknown = None;
    for line in block {
        for token in re.code.find_iter(line) {
            let owners = index.by_code(token.as_str());
            if !owners.is_empty() {
                return (owners.to_vec(), None);
            }
        }
        if unknown.is_none() {
            unknown = re.frame.captures(line).and_then(|c| {
                let root = c[1].split('.').next()?.to_string();
                (!GAME_NAMESPACES.contains(&root.as_str())).then_some(root)
            });
        }
    }
    match unknown.as_ref().and_then(|root| index.roots.get(root)) {
        Some(owners) if owners.len() == 1 => (owners.clone(), None),
        _ => (Vec::new(), unknown),
    }
}

/// Eksik içerik ve doku adlarını modların XML dosyalarında arar (tek geçiş).
fn attribute_missing(drafts: &mut [Draft], mods: &[ModRef], re: &Patterns) {
    let mut wanted: BTreeMap<String, Vec<usize>> = BTreeMap::new();
    for (i, draft) in drafts.iter().enumerate() {
        if draft.suspects.is_empty() && matches!(draft.issue.kind, Kind::MissingContent | Kind::Texture | Kind::Xml) {
            // İsteyen tanımın adı yazıyorsa sahibi onunla bulunur; eksik adın kendisi hiçbir modda geçmez.
            let pattern = if draft.issue.kind == Kind::Xml || draft.issue.message.contains("<defName>") { &re.def_name } else { &re.missing };
            if let Some(cap) = pattern.captures(&draft.issue.message) {
                if cap[1].len() >= 4 {
                    wanted.entry(cap[1].to_string()).or_default().push(i);
                    // Oyun parçalı görsellerin sonuna `_Loop`, `_Right` gibi ekler koyar; XML'de kök adı yazar.
                    if let Some((base, _)) = cap[1].rsplit_once('_').filter(|(b, _)| draft.issue.kind == Kind::Texture && b.contains('/')) {
                        wanted.entry(base.to_string()).or_default().push(i);
                    }
                }
            }
        }
    }
    if wanted.is_empty() {
        return;
    }
    let names: Vec<&String> = wanted.keys().collect();
    let pattern = names.iter().map(|n| regex::escape(n)).collect::<Vec<_>>().join("|");
    // Uzun ad önce denensin diye uzunluğa göre değil, bulunan metin tam ad olarak doğrulanır.
    let Ok(search) = regex::bytes::Regex::new(&format!(r"[>/]\s*({pattern})\s*<")) else { return };
    for (i, m) in mods.iter().enumerate() {
        let mut hits: HashSet<String> = HashSet::new();
        for part in std::fs::read_dir(&m.dir_path).into_iter().flatten().flatten() {
            if !part.file_name().eq_ignore_ascii_case("About") && part.path().is_dir() {
                walk(&part.path(), "xml", 8, &mut |path| {
                    let Ok(data) = std::fs::read(path) else { return };
                    hits.extend(search.captures_iter(&data).map(|c| String::from_utf8_lossy(&c[1]).into_owned()));
                });
            }
        }
        for draft in hits.iter().filter_map(|h| wanted.get(h)).flatten() {
            push_unique(&mut drafts[*draft].suspects, i);
        }
    }
    for draft in drafts.iter_mut().filter(|d| matches!(d.issue.kind, Kind::MissingContent | Kind::Texture | Kind::Xml)) {
        if draft.suspects.len() > MAX_SHARED_TYPE {
            draft.suspects.clear();
        }
    }
}

/// Oyunun kendi kodu bir DLC'nin içeriğini arayıp bulamıyorsa sorun bir modda değil DLC'dedir.
/// Aynı yükleme adımında art arda yazılan satırlar aynı nedene bağlanır.
fn mark_dlc_files(drafts: &mut [Draft], mods: &[ModRef], re: &Patterns) {
    let official = |i: usize| mods[i].package_id.to_lowercase().starts_with("ludeon.rimworld.");
    let owner = |d: &Draft| match d.suspects[..] {
        [i] if official(i) => Some(i),
        _ => None,
    };
    let is_lookup = |d: &Draft| d.issue.kind == Kind::MissingContent && d.issue.message.starts_with("Failed to find ");
    let mut at = 0;
    while at < drafts.len() {
        let run = drafts[at..].iter().take_while(|d| is_lookup(d)).count();
        if let Some(dlc) = drafts[at..at + run].iter().find_map(owner) {
            for draft in drafts[at..at + run].iter_mut().filter(|d| d.suspects.is_empty() || owner(d) == Some(dlc)) {
                draft.suspects = vec![dlc];
                draft.unknown = None;
            }
        }
        at += run.max(1);
    }
    let mut defined: HashMap<usize, HashSet<String>> = HashMap::new();
    for draft in drafts.iter_mut() {
        let Some(dlc) = owner(draft) else { continue };
        if draft.issue.kind == Kind::Texture {
            draft.issue.kind = Kind::DlcFiles;
        } else if is_lookup(draft) {
            // Tanım dosyada varsa DLC eksik değildir; onu yükletmeyen başka bir şey vardır.
            let names = defined.entry(dlc).or_insert_with(|| {
                let mut names = HashSet::new();
                walk(Path::new(&mods[dlc].dir_path), "xml", 10, &mut |path| {
                    let text = std::fs::read(path).unwrap_or_default();
                    names.extend(re.def_name.captures_iter(&String::from_utf8_lossy(&text)).map(|c| c[1].to_string()));
                });
                names
            });
            let found = re.missing.captures(&draft.issue.message).is_some_and(|c| names.contains(&c[1]));
            draft.issue.kind = if found { Kind::DlcBlocked } else { Kind::DlcFiles };
        }
    }
}

/// Kendi `0Harmony.dll`'ini taşıyan modlar; sürümü okunabilen varsa yalnız o sürümü taşıyanlar.
fn harmony_carriers(version: Option<&str>, mods: &[ModRef]) -> Vec<usize> {
    // Sürüm, DLL'in kaynağında UTF-16 yazılıdır.
    let wanted: Vec<u8> = version.unwrap_or_default().encode_utf16().flat_map(u16::to_le_bytes).collect();
    let (mut exact, mut all) = (Vec::new(), Vec::new());
    for (i, m) in mods.iter().enumerate().filter(|(_, m)| !m.package_id.eq_ignore_ascii_case("brrainz.harmony")) {
        walk(Path::new(&m.dir_path), "dll", 6, &mut |path| {
            if path.file_name().is_some_and(|n| n.eq_ignore_ascii_case("0Harmony.dll")) {
                push_unique(&mut all, i);
                if !wanted.is_empty() && std::fs::read(path).is_ok_and(|d| d.windows(wanted.len()).any(|w| w == wanted)) {
                    push_unique(&mut exact, i);
                }
            }
        });
    }
    if exact.is_empty() { all } else { exact }
}

pub fn analyze(text: &str, truncated: bool, mods: &[ModRef]) -> Analysis {
    let re = Patterns::new();
    let index = ModIndex::new(mods);
    let lines: Vec<&str> = text.lines().map(|l| l.trim_end()).collect();
    let version = re.version.captures(text).map(|c| c[1].to_string());
    // 1.7'den beri oyunun kendisi .NET 10'dur; CoreLib'in adı bir şey söylemez.
    let new_engine = version.as_deref().and_then(|v| v.split('.').nth(1)?.parse::<u32>().ok()).is_some_and(|minor| minor >= 7);
    let mut drafts: Vec<Draft> = Vec::new();
    let mut seen: HashMap<(Kind, String), usize> = HashMap::new();

    let mut at = 0;
    while at < lines.len() {
        let Some(mut kind) = classify(lines[at]) else {
            at += 1;
            continue;
        };
        let mut end = at + 1;
        while end < lines.len() && end - at < MAX_STACK_LINES && !lines[end].is_empty() {
            // Başlığın hemen altındaki istisna satırı aynı hatadır; yığından sonra gelen yeni hatadır.
            if is_noise(lines[end]) {
                break;
            }
            let same_error = lines[end].contains("Exception") && !re.frame.is_match(lines[end - 1]);
            if !same_error && !lines[end].starts_with("System.") && classify(lines[end]).is_some() {
                break;
            }
            end += 1;
        }
        let block = &lines[at..end];
        // Geliştirici kipinin çıktısında önem derecesi yazar: bilgi satırı hata değildir.
        if block.iter().any(|l| l.starts_with("Verse.Log:Message ") || l.trim_start().starts_with("at Verse.Log.Message(")) {
            at = end;
            continue;
        }
        // İç hata asıl nedeni söyler: "static constructor" hatasının içi çoğu zaman sürüm uyumsuzluğudur.
        if kind == Kind::Startup || kind == Kind::Runtime {
            let inner = |needle: &str| block.iter().any(|l| l.contains(needle));
            if inner("Could not load file or assembly") {
                kind = Kind::MissingLibrary;
            } else if ["TypeLoadException", "MissingMethodException", "MissingFieldException"].iter().any(|n| inner(n)) {
                kind = Kind::Outdated;
            }
        }
        // Harmony kendi modunda yenidir; aranan sınıf onda yoksa oyun başka bir kopyayı kullanmıştır.
        if matches!(kind, Kind::Outdated | Kind::Startup) && block.iter().any(|l| l.contains("Could not load type 'HarmonyLib.") && l.contains("from assembly '0Harmony")) {
            kind = Kind::OldHarmony;
        }
        if matches!(kind, Kind::Outdated | Kind::Startup) && lines[at].starts_with("Error while instantiating a mod of type") {
            kind = Kind::ModDead;
        }
        if matches!(kind, Kind::Outdated | Kind::ModDead) && !new_engine && block.iter().any(|l| l.contains("System.Private.CoreLib")) {
            kind = Kind::NewerGame;
        }
        let head: String = lines[at].chars().take(400).collect();
        let first_frames = block.iter().skip(1).take(3).copied().collect::<Vec<_>>().join("\n");
        let key = match kind {
            // Tek nedenin yüzlerce sonucu tek hatadır.
            Kind::Memory | Kind::OldHarmony => (kind, String::new()),
            Kind::MissingContent if head.contains("Could not find parent node named") => (kind, head.split(" for node").next().unwrap_or_default().to_string()),
            // Bu satırlarda sayı modun kimliğidir; farklı modlar birleşmesin.
            Kind::Duplicate | Kind::BadAbout | Kind::OddId | Kind::AboutNote => (kind, head.clone()),
            _ => (kind, re.digits.replace_all(&format!("{head}{first_frames}"), "#").into_owned()),
        };
        if let Some(&i) = seen.get(&key) {
            drafts[i].issue.count += 1;
        } else if drafts.len() < MAX_ISSUES || kind < Kind::Save {
            let (suspects, unknown) = attribute(kind, block, &index, &re);
            seen.insert(key, drafts.len());
            drafts.push(Draft {
                issue: Issue {
                    kind,
                    message: head,
                    detail: block.iter().take(25).map(|l| l.chars().take(300).collect::<String>()).collect::<Vec<_>>().join("\n"),
                    count: 1,
                    mods: Vec::new(),
                    since: None,
                },
                suspects,
                unknown,
            });
        }
        at = end;
    }
    attribute_missing(&mut drafts, mods, &re);
    mark_dlc_files(&mut drafts, mods, &re);
    if let Some(draft) = drafts.iter_mut().find(|d| d.issue.kind == Kind::OldHarmony) {
        draft.suspects = harmony_carriers(re.harmony.captures(&draft.issue.detail).as_ref().map(|c| &c[1]), mods);
    }
    // Kodu hiç yüklenemeyen modun sonraki hataları da aynı nedendendir.
    let newer: HashSet<usize> = drafts.iter().filter(|d| d.issue.kind == Kind::NewerGame).flat_map(|d| d.suspects.clone()).collect();
    for draft in drafts.iter_mut().filter(|d| d.issue.kind == Kind::Outdated && d.suspects.iter().any(|i| newer.contains(i))) {
        draft.issue.kind = Kind::NewerGame;
    }

    let mut suspects: HashMap<String, Suspect> = HashMap::new();
    for draft in &mut drafts {
        let mut blame = |id: &str, name: &str, installed: bool| {
            let s = suspects.entry(id.to_string()).or_insert_with(|| Suspect {
                id: id.to_string(),
                name: name.to_string(),
                installed,
                score: 0,
                kinds: Vec::new(),
                count: 0,
            });
            // Tekrar sayısı öne geçirmez: bir kez çıkan açılış hatası, 600 kez çıkan küçük hatadan önemlidir.
            s.score += draft.issue.kind.weight() + draft.issue.count.min(8);
            s.count += draft.issue.count;
            if !s.kinds.contains(&draft.issue.kind) {
                s.kinds.push(draft.issue.kind);
            }
        };
        for &i in &draft.suspects {
            blame(&mods[i].package_id, &mods[i].name, true);
        }
        if let Some(root) = draft.unknown.as_deref().filter(|_| draft.suspects.is_empty()) {
            blame(root, root, false);
            draft.issue.mods.push(root.to_string());
        }
        draft.issue.mods.extend(draft.suspects.iter().map(|&i| mods[i].package_id.clone()));
    }

    let mut suspects: Vec<Suspect> = suspects.into_values().collect();
    for s in &mut suspects {
        s.kinds.sort();
    }
    suspects.sort_by(|a, b| b.score.cmp(&a.score).then_with(|| a.name.cmp(&b.name)));
    let mut issues: Vec<Issue> = drafts.into_iter().map(|d| d.issue).collect();
    issues.sort_by(|a, b| a.kind.cmp(&b.kind).then(b.count.cmp(&a.count)));
    issues.truncate(MAX_ISSUES);
    Analysis {
        game_version: version,
        truncated,
        suspects,
        issues,
    }
}

/// Kayıt ve o oyunda açık olan modlar. Yalnız listelenen kayıtlar okunur; arayüzden gelen rastgele bir yol kabul edilmez.
fn session(id: &str, mods: &[ModRef]) -> Result<(reports::Report, Vec<ModRef>), String> {
    let report = reports::list().into_iter().find(|r| r.id == id).ok_or("Kayıt artık yok; listeyi yenileyin.")?;
    // Liste o oyundan beri değişmişse bugün açık olan modlar yanlış suçlanır, kapatılanlar da aklanırdı.
    let mods = match reports::mods_of(&report) {
        Some(used) => mods.iter().filter(|m| used.contains(&m.package_id.to_lowercase())).cloned().collect(),
        // Bilinmiyorsa bugünkü liste; DLC'ler kapatılmış bile olsa oyunun kendi satırlarını açıklar.
        None => mods.iter().filter(|m| m.active || m.package_id.to_lowercase().starts_with("ludeon.")).cloned().collect(),
    };
    Ok((report, mods))
}

pub fn analyze_report(id: &str, all: &[ModRef]) -> Result<Analysis, String> {
    let (report, mods) = session(id, all)?;
    let (text, truncated) = reports::read(&PathBuf::from(&report.id)).map_err(|e| e.to_string())?;
    let mut result = analyze(&text, truncated, &mods);
    find_start(&mut result.issues, &report, all);
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn index_with(mods: &[ModRef], types: &[(&str, &[usize])]) -> ModIndex {
        let mut index = ModIndex::new(mods);
        for (name, owners) in types {
            index.types.insert(name.to_string(), owners.to_vec());
        }
        index
    }

    fn m(id: &str, name: &str, dir: &str) -> ModRef {
        ModRef { package_id: id.into(), name: name.into(), dir_path: dir.into(), active: true }
    }

    #[test]
    fn finds_the_mod_behind_an_old_harmony_and_blames_none_for_memory() {
        let root = std::env::temp_dir().join(format!("rimui_harmony_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let add = |name: &str, file: &str, data: &[u8]| {
            let path = root.join(name).join(file);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, data).unwrap();
        };
        let utf16 = |s: &str| s.encode_utf16().flat_map(u16::to_le_bytes).collect::<Vec<u8>>();
        add("harmony", "1.6/Assemblies/0Harmony.dll", &utf16("2.4.2.0"));
        add("pre", "Assemblies/0Harmony.dll", &utf16("2.4.2.0"));
        add("other", "Assemblies/0Harmony.dll", &utf16("2.0.0.0"));
        add("zu", "Defs/a.xml", b"<GeneDef ParentName=\"AG_BodyBase\"><defName>ZuGen1</defName></GeneDef>");
        let dir = |n: &str| root.join(n).to_string_lossy().into_owned();
        let mods = [m("brrainz.harmony", "Harmony", &dir("harmony")), m("z.pre", "Prepatcher", &dir("pre")), m("o.o", "Other", &dir("other")), m("zu.zu", "Zu", &dir("zu"))];
        let log = "RimWorld 1.7.5041 rev1065\n\n\
            Error while instantiating a mod of type DragSelect.DragSelectMod: System.Exception: x\n ---> System.TypeLoadException: Could not load type 'HarmonyLib.HarmonyInfix' from assembly '0Harmony, Version=2.4.2.0, Culture=neutral'.\n   at System.X.Y() in System.Private.CoreLib.dll:token 0x1\n\n\
            Texture cache write failed for 'Textures/a.png': Insufficient memory to continue the execution of the program.\n\n\
            Failed to load texture 'C:\\RW\\Mods\\other\\a.png': Exception of type 'System.OutOfMemoryException' was thrown.\n\n\
            XML error: Could not find parent node named \"AG_BodyBase\" for node \"GeneDef\". Full node: <GeneDef ParentName=\"AG_BodyBase\"><defName>ZuGen1</defName>\n\n\
            XML error: Could not find parent node named \"AG_BodyBase\" for node \"GeneDef\". Full node: <GeneDef ParentName=\"AG_BodyBase\"><defName>ZuGen2</defName>\n";
        let found: Vec<_> = analyze(log, false, &mods).issues.into_iter().map(|i| (i.kind, i.count, i.mods)).collect();
        assert_eq!(found, [
            (Kind::Memory, 2, vec![]),
            (Kind::OldHarmony, 1, vec!["z.pre".to_string()]),
            (Kind::MissingContent, 2, vec!["zu.zu".to_string()]),
        ]);
        std::fs::remove_dir_all(root).unwrap();
    }

    /// Gerçek bir kaydı ekrana döker: `RIMUI_LOG=dosya cargo test dump_log -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn dump_log() {
        let (text, _) = reports::read(Path::new(&std::env::var("RIMUI_LOG").unwrap())).unwrap();
        for i in analyze(&text, false, &[]).issues {
            println!("{:?} x{} {:?} [{}] | {}", i.kind, i.count, i.mods, i.detail.trim().len(), i.message.chars().take(170).collect::<String>());
        }
    }

    #[test]
    fn recognises_the_same_error_in_another_session() {
        let digits = Patterns::new().digits;
        let log = "x\nError ticking thing 4821 at 0x1f\ny";
        assert!(has_error(log, "Error ticking thing 77 at 0x1f", &digits));
        assert!(!has_error(log, "Error drawing thing 4821 at 0x1f", &digits));
    }

    #[test]
    fn classifies_real_log_lines() {
        for (line, kind) in [
            ("Error in static constructor of MVCF.ModCompat.DualWieldCompat: System.TypeInitializationException: The type", Kind::Startup),
            ("Could not resolve cross-reference: No RimWorld.StatDef named MeditationFocusGain found to give to X", Kind::MissingContent),
            ("Could not load reference to Verse.ThingDef named Plant_TreeAnima", Kind::Save),
            ("Exception reading Filth_Various.xml as XML: System.Xml.XmlException: Root element is missing.", Kind::Xml),
            ("NullReferenceException: Object reference not set to an instance of an object", Kind::Runtime),
            ("Could not load UnityEngine.Texture2D at UI/Abilities/Stun in any active mod or in base resources.", Kind::Texture),
            ("Caught exception while loading play data but there are active mods other than Core. Resetting mods config and trying again.", Kind::ModsReset),
            ("[Some Mod] Patch operation Verse.PatchOperationReplace(xpath=\"Defs\") failed", Kind::Patch),
        ] {
            assert_eq!(classify(line), Some(kind), "{line}");
        }
        for line in ["  at Verse.Log.Error (System.String text)", "Initialize engine version: 2022.3.35f1", "", "Loading game from file x with mods:"] {
            assert_eq!(classify(line), None, "{line}");
        }
    }

    #[test]
    fn a_bundled_library_is_no_proof_and_a_dead_mod_is_named() {
        let mods = [m("l.l", "Lagless", "/yok/l"), m("p.p", "Performance Fish", "/yok/p")];
        let index = index_with(&mods, &[("System.Reflection.TargetInvocationException", &[0]), ("HarmonyLib.AccessTools", &[0]), ("PerformanceFish.GasGrid", &[1])]);
        let re = Patterns::new();
        let named = ["Performance Fish encountered an exception while trying to initialize GasGrid:", "System.Reflection.TargetInvocationException: x"];
        assert_eq!(attribute(Kind::Startup, &named, &index, &re).0, vec![1]);
        let stack = ["Hata", "System.Reflection.TargetInvocationException: x", "  at HarmonyLib.AccessTools.Method(Type t)", "  at PerformanceFish.GasGrid.Run()"];
        assert_eq!(attribute(Kind::Startup, &stack, &index, &re).0, vec![1]);
        let log = "RimWorld 1.7.5041 rev1\n\nError while instantiating a mod of type PerformanceFish.Main: System.Exception: x\n   at A.B()\n";
        assert_eq!(analyze(log, false, &[]).issues[0].kind, Kind::ModDead);
    }

    #[test]
    fn blames_first_mod_frame_and_ignores_shared_libraries() {
        let mods = [m("a.a", "A", "/yok/a"), m("b.b", "B", "/yok/b"), m("c.c", "C", "/yok/c")];
        let index = index_with(&mods, &[("AyMod.Patches.Tick", &[0]), ("BeMod.Other", &[1]), ("Shared.Api", &[0, 1, 2])]);
        let re = Patterns::new();
        let block = [
            "NullReferenceException: Object reference not set",
            "  at Shared.Api.Call () [0x00000] in <abc>:0",
            "  at AyMod.Patches.Tick.Postfix (Verse.Pawn p) [0x00000] in <abc>:0",
            "  at BeMod.Other.Run () [0x00000] in <abc>:0",
        ];
        assert_eq!(attribute(Kind::Runtime, &block, &index, &re).0, vec![0]);
        let vanilla = ["NullReferenceException: x", "  at Verse.Pawn.Tick () [0x00000] in <abc>:0"];
        assert_eq!(attribute(Kind::Runtime, &vanilla, &index, &re), (vec![], None));
        let removed = ["NullReferenceException: x", "  at TorannMagic.Comp.Tick () [0x00000] in <abc>:0"];
        assert_eq!(attribute(Kind::Runtime, &removed, &index, &re).1.as_deref(), Some("TorannMagic"));
    }

    #[test]
    fn reads_game_mod_list_warnings() {
        let dir = std::env::temp_dir().join(format!("rimui_doctor_dlc_{}", std::process::id()));
        std::fs::create_dir_all(dir.join("Defs")).unwrap();
        std::fs::write(dir.join("Defs/a.xml"), "<li>Fishing</li><defName>LeaveShip</defName><texturePath>Terrain/Misc/Loop</texturePath>").unwrap();
        let mods = [m("ludeon.rimworld.odyssey", "Odyssey", &dir.to_string_lossy()), m("brrainz.harmony", "Harmony", "/yok/2009463077")];
        let log = "RimWorld 1.6.4633 rev1246\n\
            Mod  is missing supported versions list in About.xml! (example: x)\n\
            Mod 1572351734 is missing packageId in About.xml! (example: <packageId>AuthorName.ModName.Specific</packageId>)\n\
            Mod 3310690523 is missing packageId in About.xml! (example: <packageId>AuthorName.ModName.Specific</packageId>)\n\
            Mod Uzay <packageId> (\u{39b}.Uzay) is not in valid format.\n\
            Tried loading mod with the same packageId multiple times: brrainz.harmony. Ignoring the duplicates.\n\
            C:\\RW\\Mods\\3515420793\nC:\\RW\\Mods\\2009463077\n\
            Mod Royalty <packageId> contains word \"Ludeon\", which is reserved for official content.\n\
            Failed to find Verse.WorkTypeDef named Fishing. There are 22 defs of this type loaded.\n\
            Failed to find Verse.JobDef named LeaveShip. There are 325 defs of this type loaded.\n\
            Knowledge data was missing key EditingMemes. Adding it...\n\
            Could not load Texture2D at 'Terrain/Misc/Loop' in any active mod or in base resources.\nMatFrom with null sourceTex.\n";
        let a = analyze(log, false, &mods);
        std::fs::remove_dir_all(&dir).unwrap();
        let of = |kind| a.issues.iter().filter(|i| i.kind == kind).collect::<Vec<_>>();
        assert_eq!(of(Kind::Duplicate)[0].mods, ["brrainz.harmony"]);
        assert!(of(Kind::Duplicate)[0].detail.contains("3515420793"));
        assert_eq!(of(Kind::BadAbout).iter().map(|i| i.mods[0].as_str()).collect::<Vec<_>>(), ["1572351734", "3310690523"]);
        assert_eq!(of(Kind::OddId)[0].mods, ["Uzay"]);
        assert_eq!(of(Kind::AboutNote).len(), 2);
        assert_eq!(of(Kind::DlcFiles).iter().filter(|i| i.mods == ["ludeon.rimworld.odyssey"]).count(), 2);
        assert_eq!(of(Kind::DlcBlocked)[0].mods, ["ludeon.rimworld.odyssey"]);
        assert!(a.issues.iter().all(|i| !i.detail.contains("Knowledge data")));
        assert_eq!(a.issues.len(), 9);
    }

    #[test]
    fn explains_mods_built_for_a_newer_game() {
        let mods = [m("a.tabs", "Tabs", "/yok/1")];
        let mut index = index_with(&mods, &[("NoMoreTabs.SectionDef", &[0])]);
        index.assemblies.insert("nomoretabs".into(), vec![0]);
        let re = Patterns::new();
        let load = "ReflectionTypeLoadException getting types in assembly NoMoreTabs: System.Reflection.ReflectionTypeLoadException: x";
        let def = "Type NoMoreTabs.SectionDef is not a Def type or could not be found, in file Sections.xml. Context: <NoMoreTabs.SectionDef>";
        assert_eq!((classify(load), classify(def)), (Some(Kind::Outdated), Some(Kind::Outdated)));
        assert_eq!(attribute(Kind::NewerGame, &[load], &index, &re).0, vec![0]);
        assert_eq!(attribute(Kind::Outdated, &[def], &index, &re).0, vec![0]);
        let log = format!("{load}\nCould not resolve type (expected class 'System.Object' in assembly 'System.Private.CoreLib, Version=10.0.0.0')\n");
        assert_eq!(analyze(&log, false, &[]).issues[0].kind, Kind::NewerGame);
    }

    #[test]
    fn header_and_exception_are_one_error() {
        let log = "Error while instantiating a mod of type A.B:\nSystem.X\nNullReferenceException: x\n  at A.B.Run () [0x0]\nInvalidOperationException: y\n";
        assert_eq!(analyze(log, false, &[]).issues.len(), 2);
    }

    #[test]
    fn uses_paths_prefixes_and_xml_and_counts_repeats() {
        let dir = std::env::temp_dir().join(format!("rimui_doctor_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let xml_mod = dir.join("xmlmod/Defs");
        std::fs::create_dir_all(&xml_mod).unwrap();
        std::fs::write(xml_mod.join("a.xml"), "<Defs><stat> MissingThing </stat></Defs>").unwrap();
        let mods = [
            m("path.mod", "Yol Modu", "/yok/12345"),
            m("ad.mod", "Güzel Mod", "/yok/adli"),
            m("xml.mod", "Xml Modu", &dir.join("xmlmod").to_string_lossy()),
        ];
        let log = "RimWorld 1.6.4518 rev1\n\n\
            [Baska] Patch operation Verse.PatchOperationAdd failed\nfile: C:\\Steam\\workshop\\content\\294100\\12345\\Patches\\x.xml\n\n\
            [Güzel Mod] System.Exception: bozuldu\n\n[Güzel Mod] System.Exception: bozuldu\n\n\
            Could not resolve cross-reference: No Verse.ThingDef named MissingThing found to give to X\n";
        let result = analyze(log, false, &mods);
        std::fs::remove_dir_all(&dir).unwrap();
        assert_eq!(result.game_version.as_deref(), Some("1.6.4518"));
        let of = |kind| result.issues.iter().find(|i| i.kind == kind).unwrap();
        assert_eq!(of(Kind::Patch).mods, ["path.mod"]);
        assert_eq!((of(Kind::Runtime).mods.clone(), of(Kind::Runtime).count), (vec!["ad.mod".to_string()], 2));
        assert_eq!(of(Kind::MissingContent).mods, ["xml.mod"]);
        assert_eq!(result.suspects.len(), 3);
    }

    /// Gerçek kayıt + gerçek mod klasörüyle elle deneme:
    /// `RIMUI_LOG=… RIMUI_MODS=… cargo test real_log -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn real_log() {
        let root = std::env::var("RIMUI_MODS").unwrap();
        let mods: Vec<ModRef> = std::fs::read_dir(root).unwrap().flatten().map(|e| {
            let n = e.file_name().to_string_lossy().into_owned();
            m(&n, &n, &e.path().to_string_lossy())
        }).collect();
        let started = std::time::Instant::now();
        let (text, truncated) = reports::read(Path::new(&std::env::var("RIMUI_LOG").unwrap())).unwrap();
        let a = analyze(&text, truncated, &mods);
        println!("{:?} sürüm {:?}, {} hata türü", started.elapsed(), a.game_version, a.issues.len());
        for s in a.suspects.iter().take(12) {
            println!("ŞÜPHELİ {} kurulu={} puan={} adet={} {:?}", s.name, s.installed, s.score, s.count, s.kinds);
        }
        for i in a.issues.iter().take(25) {
            println!("{:?} x{} {:?} {}", i.kind, i.count, i.mods, i.message.chars().take(130).collect::<String>());
        }
    }
}
