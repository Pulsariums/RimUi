//! Belleğin neden dolduğu: bilgisayarda ne kadar bellek var ve açık modların görselleri ne kadar istiyor.

use super::{reports, ModRef};
use regex::Regex;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;

#[derive(serde::Serialize, Clone, Debug, PartialEq)]
pub struct ModTextures {
    pub id: String,
    pub name: String,
    pub files: u32,
    /// Oyunda tuttuğu yer: oyun görselleri sıkıştırıp ara boyutlarını ekler.
    pub bytes: u64,
}

#[derive(serde::Serialize, Clone, Debug, Default)]
pub struct Needs {
    /// Büyükten küçüğe.
    pub mods: Vec<ModTextures>,
    pub total: u64,
    /// Aynı görsellerin sıkıştırılmadan önceki hâli; oyun ilk açılışta bundan geçer.
    pub unpacked: u64,
    pub ram: u64,
    /// Windows disk belleği, Linux takas alanı.
    pub page_file: u64,
    /// Diğer programların şu an kullandığı; oyun açıkken bilinmez.
    pub others: Option<u64>,
    /// Kayıtta yazan ekran kartı belleği: en çok kullanılan ve sınır.
    pub graphics: Option<(u64, u64)>,
}

/// Toplam RAM, RAM + disk belleği, bunun boşta olanı.
#[cfg(windows)]
fn machine() -> Option<(u64, u64, u64)> {
    use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
    let mut s: MEMORYSTATUSEX = unsafe { std::mem::zeroed() };
    s.dwLength = std::mem::size_of::<MEMORYSTATUSEX>() as u32;
    // Yapı doğru boyutla verilir; işlev yalnız onu doldurur.
    (unsafe { GlobalMemoryStatusEx(&mut s) } != 0).then_some((s.ullTotalPhys, s.ullTotalPageFile, s.ullAvailPageFile))
}

#[cfg(not(windows))]
fn machine() -> Option<(u64, u64, u64)> {
    let text = std::fs::read_to_string("/proc/meminfo").ok()?;
    let get = |key: &str| text.lines().find_map(|l| l.strip_prefix(key)?.split_whitespace().next()?.parse::<u64>().ok()).map(|kb| kb * 1024);
    let ram = get("MemTotal:")?;
    Some((ram, ram + get("SwapTotal:")?, get("MemAvailable:")? + get("SwapFree:")?))
}

/// `WDDM this process: dedicated 1.07 GiB of 7.02 GiB budget` satırlarının en yükseği.
fn graphics(text: &str) -> Option<(u64, u64)> {
    let line = Regex::new(r"dedicated ([\d.]+) ([KMG])iB of ([\d.]+) ([KMG])iB budget").expect("sabit desen");
    let bytes = |n: &str, unit: &str| {
        let scale = match unit { "K" => 10, "M" => 20, _ => 30 };
        (n.parse::<f64>().unwrap_or(0.0) * f64::from(1u32 << scale)) as u64
    };
    line.captures_iter(text).map(|c| (bytes(&c[1], &c[2]), bytes(&c[3], &c[4]))).max()
}

fn version_of(name: &str) -> Option<(u32, u32)> {
    let (major, minor) = name.trim_start_matches('v').split_once('.')?;
    Some((major.parse().ok()?, minor.parse().ok()?))
}

/// Oyunun bu moddan yüklediği klasörler; önce gelen, aynı adlı dosyada geçerlidir.
fn load_folders(root: &Path, game: (u32, u32), active: &HashSet<String>) -> Vec<PathBuf> {
    if let Ok(xml) = std::fs::read_to_string(root.join("LoadFolders.xml")) {
        let block = Regex::new(r"(?s)<(v?\d+\.\d+|default)>(.*?)</(?:v?\d+\.\d+|default)>").expect("sabit desen");
        let item = Regex::new(r"(?s)<li([^>]*)>(.*?)</li>").expect("sabit desen");
        let rule = Regex::new(r#"(IfModActive|IfModNotActive)\s*=\s*"([^"]*)""#).expect("sabit desen");
        let blocks: Vec<_> = block.captures_iter(&xml).map(|c| (version_of(&c[1]), c.get(2).map_or("", |m| m.as_str()))).collect();
        let chosen = blocks.iter().find(|b| b.0 == Some(game))
            .or_else(|| blocks.iter().find(|b| b.0.is_none()))
            .or_else(|| blocks.iter().filter(|b| b.0 < Some(game)).max_by_key(|b| b.0));
        if let Some((_, body)) = chosen {
            let mut found: Vec<PathBuf> = item.captures_iter(body)
                .filter(|c| rule.captures_iter(&c[1]).all(|r| {
                    let any = r[2].split(',').any(|id| active.contains(&id.trim().to_lowercase()));
                    any == (&r[1] == "IfModActive")
                }))
                .map(|c| root.join(c[2].trim().trim_matches(['/', '\\'])))
                .collect();
            found.reverse();
            return found;
        }
    }
    let versions = std::fs::read_dir(root).into_iter().flatten().flatten().filter_map(|e| Some((version_of(&e.file_name().to_string_lossy())?, e.path())));
    let newest = versions.filter(|(v, _)| *v <= game).max_by_key(|(v, _)| *v).map(|(_, path)| path);
    newest.into_iter().chain([root.join("Common"), root.to_path_buf()]).collect()
}

fn collect(dir: &Path, base: &Path, files: &mut HashMap<String, PathBuf>) {
    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let (Ok(kind), path) = (entry.file_type(), entry.path()) else { continue };
        if kind.is_dir() {
            collect(&path, base, files);
        } else if let Some(ext) = path.extension().map(|e| e.to_string_lossy().to_lowercase()).filter(|e| ["png", "jpg", "jpeg", "dds"].contains(&e.as_str())) {
            let key = path.with_extension("").strip_prefix(base).unwrap_or(&path).to_string_lossy().replace('\\', "/").to_lowercase();
            // Aynı görselin .dds hâli varsa oyun onu yükler.
            if ext == "dds" || !files.contains_key(&key) {
                files.insert(key, path);
            }
        }
    }
}

/// Dosya sayısı, oyundaki yeri, sıkıştırılmadan önceki yeri. Yalnız dosya başları okunur.
fn textures(folders: &[PathBuf]) -> (u32, u64, u64) {
    let mut all: HashMap<String, PathBuf> = HashMap::new();
    for folder in folders {
        let base = folder.join("Textures");
        let mut own = HashMap::new();
        collect(&base, &base, &mut own);
        for (key, path) in own {
            all.entry(key).or_insert(path);
        }
    }
    all.values().fold((0, 0, 0), |(n, kept, raw), path| {
        if path.extension().is_some_and(|e| e.eq_ignore_ascii_case("dds")) {
            let size = path.metadata().map_or(0, |m| m.len());
            return (n + 1, kept + size, raw + size);
        }
        // Nokta başına 1 bayta sıkışır, açık hâli 4 bayttır; ara boyutlar üçte bir ekler.
        let pixels = imagesize::size(path).map_or(0, |s| s.width as u64 * s.height as u64);
        (n + 1, kept + pixels * 4 / 3, raw + pixels * 16 / 3)
    })
}

fn measure(mods: &[ModRef], game: (u32, u32)) -> (Vec<ModTextures>, u64) {
    let active: HashSet<String> = mods.iter().map(|m| m.package_id.to_lowercase()).collect();
    let (next, unpacked, found) = (AtomicUsize::new(0), Mutex::new(0), Mutex::new(Vec::new()));
    std::thread::scope(|scope| {
        for _ in 0..std::thread::available_parallelism().map_or(4, |n| n.get()).min(8) {
            scope.spawn(|| {
                while let Some(m) = mods.get(next.fetch_add(1, Ordering::Relaxed)) {
                    let (files, bytes, raw) = textures(&load_folders(Path::new(&m.dir_path), game, &active));
                    if files > 0 {
                        *unpacked.lock().unwrap() += raw;
                        found.lock().unwrap().push(ModTextures { id: m.package_id.clone(), name: m.name.clone(), files, bytes });
                    }
                }
            });
        }
    });
    let mut found = found.into_inner().unwrap();
    found.sort_by(|a, b| b.bytes.cmp(&a.bytes).then_with(|| a.name.cmp(&b.name)));
    (found, unpacked.into_inner().unwrap())
}

pub fn needs(id: &str, mods: &[ModRef]) -> Result<Needs, String> {
    let (report, mods) = super::session(id, mods)?;
    let (text, _) = reports::read(Path::new(&report.id)).map_err(|e| e.to_string())?;
    let version = super::Patterns::new().version.captures(&text).and_then(|c| {
        let mut parts = c[1].split('.');
        version_of(&format!("{}.{}", parts.next()?, parts.next()?))
    });
    let (mods, unpacked) = measure(&mods, version.unwrap_or((1, u32::MAX)));
    let (ram, limit, free) = machine().unwrap_or_default();
    Ok(Needs {
        total: mods.iter().map(|m| m.bytes).sum(),
        mods,
        unpacked,
        ram,
        page_file: limit.saturating_sub(ram),
        others: (ram > 0 && !crate::game::is_running()).then(|| limit.saturating_sub(free)),
        graphics: graphics(&text),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Yalnız başlığı olan PNG; boyutu okumaya yeter.
    fn png(w: u32, h: u32) -> Vec<u8> {
        let mut d = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR".to_vec();
        d.extend(w.to_be_bytes());
        d.extend(h.to_be_bytes());
        d.extend([8, 6, 0, 0, 0, 0, 0, 0, 0]);
        d
    }

    #[test]
    fn counts_only_the_textures_the_game_loads() {
        let root = std::env::temp_dir().join(format!("rimui_mem_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let add = |file: &str, data: &[u8]| {
            let path = root.join(file);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, data).unwrap();
        };
        add("a/Textures/x.png", &png(300, 100));
        add("a/1.6/Textures/x.png", &png(30, 10));
        add("a/1.5/Textures/old.png", &png(3000, 1000));
        add("a/Textures/y.png", &png(3000, 1000));
        add("a/Textures/y.dds", &[0; 500]);
        add("b/LoadFolders.xml", b"<loadFolders><v1.6><li>Old</li></v1.6><v1.7><li>/</li><li IfModActive=\"yok.mod\">Extra</li><li IfModActive=\"A.A\">With</li></v1.7></loadFolders>");
        add("b/Extra/Textures/e.png", &png(3000, 3000));
        add("b/Old/Textures/o.png", &png(3000, 3000));
        add("b/With/Textures/w.png", &png(60, 10));
        add("b/Textures/r.png", &png(30, 10));
        let m = |id: &str| ModRef { package_id: id.into(), name: id.into(), dir_path: root.join(&id[..1]).to_string_lossy().into(), active: true };
        let (found, unpacked) = measure(&[m("a.a"), m("b.b")], (1, 7));
        assert_eq!(found.iter().map(|m| (m.name.as_str(), m.files, m.bytes)).collect::<Vec<_>>(), [("b.b", 2, 1200), ("a.a", 2, 900)]);
        assert_eq!(unpacked, 4800 + 1600 + 500);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn reads_the_machine_and_the_graphics_card() {
        let (ram, limit, free) = machine().unwrap();
        assert!(ram > 0 && limit >= ram && free <= limit);
        let log = "WDDM this process: dedicated 701.7 MiB of 7.02 GiB budget\nx\nWDDM this process: dedicated 1.50 GiB of 7.00 GiB budget, shared 1 MiB";
        assert_eq!(graphics(log), Some((3 << 29, 7 << 30)));
        assert_eq!(graphics("yok"), None);
    }
}
