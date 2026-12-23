//! RimWorld'ün hata kayıtlarını bulur: `Player.log`, `Player-prev.log` ve Unity çökme klasörleri.
//! Oyun yalnız son iki oturumu tutar; öncekiler uygulama verisindeki `logs` klasöründe ZIP olarak saklanır.

use crate::mod_engine::safe_path;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

/// Kayıt dosyası onlarca GB olabilir; yalnız başı (yükleme hataları) ve sonu (çökme anı) okunur.
const HEAD_BYTES: u64 = 12 * 1024 * 1024;
const TAIL_BYTES: u64 = 4 * 1024 * 1024;
/// Saklanan oturum sayısı; bir kayıt sıkışınca birkaç yüz KB'tır.
const MAX_ARCHIVED: usize = 128;
const GAME_DIR: &str = "Ludeon Studios/RimWorld by Ludeon Studios";

#[derive(serde::Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum ReportKind {
    Current,
    Previous,
    Crash,
    Archived,
}

#[derive(serde::Serialize, Clone, Debug)]
pub struct Report {
    /// Kaydın tam yolu; çözümleme yalnız bu listedeki yolları kabul eder.
    pub id: String,
    pub kind: ReportKind,
    pub modified_ms: u64,
    pub size: u64,
}

fn report(path: PathBuf, kind: ReportKind) -> Option<Report> {
    let meta = path.metadata().ok().filter(|m| m.is_file() && m.len() > 0)?;
    let modified = meta.modified().ok()?.duration_since(UNIX_EPOCH).ok()?;
    Some(Report {
        id: path.to_string_lossy().into_owned(),
        kind,
        modified_ms: modified.as_millis() as u64,
        size: meta.len(),
    })
}

/// Oyunun kayıt klasörleri: yerel kurulum ve Linux'ta Proton önekleri.
fn log_dirs() -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = safe_path::mods_config_path()
        .and_then(|config| Some(config.parent()?.parent()?.to_path_buf()))
        .into_iter()
        .collect();
    if cfg!(target_os = "linux") {
        for root in crate::path_detect::steam_library_roots() {
            for base in [root.clone(), root.join("steamapps")] {
                dirs.push(
                    base.join("compatdata/294100/pfx/drive_c/users/steamuser/AppData/LocalLow").join(GAME_DIR),
                );
            }
        }
    }
    dirs
}

fn live() -> Vec<Report> {
    let dirs = log_dirs();
    // Unity 2022 ve öncesi kayıt klasörünü, sonrası geçici klasörü kullanır.
    let mut crash_roots: Vec<PathBuf> = dirs.iter().map(|d| d.join("Crashes")).collect();
    if cfg!(windows) {
        crash_roots.push(std::env::temp_dir().join(GAME_DIR).join("Crashes"));
    }
    collect(&dirs, &crash_roots)
}

fn archive_dir() -> Option<PathBuf> {
    Some(crate::steamcmd::managed_steamcmd_dir()?.parent()?.join("logs"))
}

/// Oyunun elindeki ve saklanan bütün kayıtlar, yeniden eskiye.
pub fn list() -> Vec<Report> {
    let mut reports = live();
    if let Some(dir) = archive_dir() {
        store(&dir, &reports);
        let known: Vec<(u64, u64)> = reports.iter().map(|r| (r.modified_ms, r.size)).collect();
        reports.extend(archived(&dir).into_iter().filter(|r| !known.contains(&(r.modified_ms, r.size))));
        reports.sort_by_key(|r| std::cmp::Reverse(r.modified_ms));
    }
    reports
}

/// Oyun açılırken eski kaydın üstüne yazar; bundan önce çağrılır.
pub fn archive() {
    if let Some(dir) = archive_dir() {
        store(&dir, &live());
    }
}

/// Saklanan oyunlar, yeniden eskiye.
pub fn sessions() -> Vec<Report> {
    archive_dir().map(|d| archived(&d)).unwrap_or_default()
}

const MODS_ENTRY: &str = "mods.txt";

/// Oyunun o kaydı yazarken kullandığı liste: ayar dosyası kayıttan eskiyse odur.
/// Kayıttan sonra değiştiyse o günkü liste artık bilinmez.
fn used_mods(report: &Report) -> Option<Vec<String>> {
    let config = Path::new(&report.id).parent()?.join("Config/ModsConfig.xml");
    if crate::library::modified_ms(&config) > report.modified_ms {
        return None;
    }
    let mods = crate::mod_engine::xml_parser::parse_mods_config_xml(&config).ok()?.active_mods;
    Some(mods.into_iter().map(|m| m.to_lowercase()).collect())
}

/// Kayıtla birlikte saklanan mod listesi (küçük harfli paket kimlikleri).
pub fn mods_of(report: &Report) -> Option<Vec<String>> {
    let same = |r: &Report| (r.modified_ms, r.size) == (report.modified_ms, report.size);
    let stored = archived(&archive_dir()?).into_iter().find(same)?;
    stored_mods(Path::new(&stored.id))
}

fn stored_mods(archive: &Path) -> Option<Vec<String>> {
    let mut zip = zip::ZipArchive::new(std::fs::File::open(archive).ok()?).ok()?;
    let mut text = String::new();
    zip.by_name(MODS_ENTRY).ok()?.take(4 * 1024 * 1024).read_to_string(&mut text).ok()?;
    Some(text.lines().map(str::to_string).collect())
}

/// Dosya adı `<zaman>-<boyut>[-cut].zip`: listelemek için arşivi açmak gerekmez.
fn archived(dir: &Path) -> Vec<Report> {
    let mut reports: Vec<Report> = std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| {
            let path = e.path();
            let name = path.file_name()?.to_str()?.strip_suffix(".zip")?.to_string();
            let mut parts = name.split('-');
            let (modified_ms, size) = (parts.next()?.parse().ok()?, parts.next()?.parse().ok()?);
            Some(Report { id: path.to_string_lossy().into_owned(), kind: ReportKind::Archived, modified_ms, size })
        })
        .collect();
    reports.sort_by_key(|r| std::cmp::Reverse(r.modified_ms));
    reports
}

fn store(dir: &Path, reports: &[Report]) {
    // Eskiden yeniye: süren oturumun yarım kopyası, tamamlanınca yenisiyle değişir.
    for report in reports.iter().rev().filter(|r| matches!(r.kind, ReportKind::Current | ReportKind::Previous)) {
        let stored = archived(dir);
        if stored.iter().any(|a| (a.modified_ms, a.size) == (report.modified_ms, report.size)) {
            continue;
        }
        if let Err(e) = store_one(dir, report, stored.first()) {
            eprintln!("[logs] kayıt saklanamadı: {e}");
        }
    }
    for old in archived(dir).iter().skip(MAX_ARCHIVED) {
        let _ = std::fs::remove_file(&old.id);
    }
}

fn store_one(dir: &Path, report: &Report, newest: Option<&Report>) -> std::io::Result<()> {
    let (text, truncated) = read(Path::new(&report.id))?;
    std::fs::create_dir_all(dir)?;
    let suffix = if truncated { "-cut" } else { "" };
    let target = dir.join(format!("{}-{}{suffix}.zip", report.modified_ms, report.size));
    let temp = target.with_extension("tmp");
    let mut zip = zip::ZipWriter::new(std::fs::File::create(&temp)?);
    zip.start_file("Player.log", zip::write::SimpleFileOptions::default())?;
    zip.write_all(text.as_bytes())?;
    if let Some(mods) = used_mods(report) {
        zip.start_file(MODS_ENTRY, zip::write::SimpleFileOptions::default())?;
        zip.write_all(mods.join("\n").as_bytes())?;
    }
    zip.finish()?;
    std::fs::rename(&temp, &target)?;
    if let Some(old) = newest.filter(|old| old.modified_ms < report.modified_ms && old.size < report.size) {
        if read(Path::new(&old.id)).is_ok_and(|(before, _)| text.starts_with(&before)) {
            let _ = std::fs::remove_file(&old.id);
        }
    }
    Ok(())
}

fn collect(dirs: &[PathBuf], crash_roots: &[PathBuf]) -> Vec<Report> {
    let mut reports = Vec::new();
    for dir in dirs {
        reports.extend(report(dir.join("Player.log"), ReportKind::Current));
        reports.extend(report(dir.join("Player-prev.log"), ReportKind::Previous));
    }
    for root in crash_roots {
        for entry in std::fs::read_dir(root).into_iter().flatten().flatten() {
            let folder = entry.path();
            let file = ["Player.log", "output_log.txt", "error.log"].iter().map(|n| folder.join(n)).find(|p| p.is_file());
            reports.extend(file.and_then(|p| report(p, ReportKind::Crash)));
        }
    }
    let mut seen = std::collections::HashSet::new();
    reports.retain(|r| seen.insert(std::fs::canonicalize(&r.id).unwrap_or_else(|_| PathBuf::from(&r.id))));
    reports.sort_by_key(|r| std::cmp::Reverse(r.modified_ms));
    reports
}

/// Kaydı okur. Dosya sınırdan büyükse ortası atlanır ve ikinci değer `true` olur.
pub fn read(path: &Path) -> std::io::Result<(String, bool)> {
    if path.extension().is_some_and(|e| e == "zip") {
        let mut zip = zip::ZipArchive::new(std::fs::File::open(path)?)?;
        let mut bytes = Vec::new();
        zip.by_index(0)?.take(HEAD_BYTES + TAIL_BYTES + 1024).read_to_end(&mut bytes)?;
        let truncated = path.file_stem().is_some_and(|n| n.to_string_lossy().ends_with("-cut"));
        return Ok((String::from_utf8_lossy(&bytes).into_owned(), truncated));
    }
    read_limited(path, HEAD_BYTES, TAIL_BYTES)
}

fn read_limited(path: &Path, head: u64, tail: u64) -> std::io::Result<(String, bool)> {
    let mut file = std::fs::File::open(path)?;
    let size = file.metadata()?.len();
    let mut bytes = Vec::new();
    let truncated = size > head + tail;
    if truncated {
        (&mut file).take(head).read_to_end(&mut bytes)?;
        bytes.extend_from_slice(b"\n\n");
        file.seek(SeekFrom::Start(size - tail))?;
        (&mut file).take(tail).read_to_end(&mut bytes)?;
    } else {
        file.take(head + tail).read_to_end(&mut bytes)?;
    }
    Ok((String::from_utf8_lossy(&bytes).into_owned(), truncated))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_old_sessions_once_and_limits_their_number() {
        let dir = std::env::temp_dir().join(format!("rimui_archive_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let (log, archive) = (dir.join("Player.log"), dir.join("logs"));
        let session = |text: &str, modified_ms: u64| {
            std::fs::write(&log, text).unwrap();
            store(&archive, &[Report { id: log.to_string_lossy().into_owned(), kind: ReportKind::Current, modified_ms, size: text.len() as u64 }]);
        };
        session("oturum 1", 10);
        session("oturum 1", 10);
        session("oturum 2 yarim", 20);
        session("oturum 2 yarim ve sonu", 30);
        let kept = archived(&archive);
        assert_eq!(kept.iter().map(|r| r.modified_ms).collect::<Vec<_>>(), [30, 10]);
        assert_eq!(read(Path::new(&kept[0].id)).unwrap(), ("oturum 2 yarim ve sonu".to_string(), false));
        for i in 0..MAX_ARCHIVED as u64 + 3 {
            session(&format!("ayri {i}"), 100 + i);
        }
        assert_eq!(archived(&archive).len(), MAX_ARCHIVED);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn remembers_the_mods_of_that_session() {
        let dir = std::env::temp_dir().join(format!("rimui_logmods_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("Config")).unwrap();
        let config = |ids: &str| std::fs::write(dir.join("Config/ModsConfig.xml"), format!("<ModsConfigData><version>1.6</version><activeMods>{ids}</activeMods></ModsConfigData>")).unwrap();
        let archive = dir.join("logs");
        let log = dir.join("Player.log");
        std::fs::write(&log, "kayit").unwrap();
        let save = |modified_ms: u64| {
            store(&archive, &[Report { id: log.to_string_lossy().into_owned(), kind: ReportKind::Current, modified_ms, size: 5 }]);
            stored_mods(Path::new(&archived(&archive).into_iter().find(|r| r.modified_ms == modified_ms).unwrap().id))
        };
        config("<li>Ludeon.RimWorld</li><li>a.b</li>");
        assert_eq!(save(u64::MAX - 1).unwrap(), ["ludeon.rimworld", "a.b"]);
        // Ayar dosyası kayıttan yeni: liste o oyunun listesi sayılmaz.
        assert_eq!(save(5), None);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn finds_logs_and_crashes_and_reads_only_the_ends() {
        let dir = std::env::temp_dir().join(format!("rimui_logs_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("Crashes/Crash_1")).unwrap();
        std::fs::create_dir_all(dir.join("Crashes/bos")).unwrap();
        std::fs::write(dir.join("Player.log"), "basla".to_string() + &"x".repeat(100) + "son").unwrap();
        std::fs::write(dir.join("Player-prev.log"), "").unwrap();
        std::fs::write(dir.join("Crashes/Crash_1/error.log"), "cokme").unwrap();
        let found = collect(std::slice::from_ref(&dir), &[dir.join("Crashes")]);
        assert_eq!(found.len(), 2);
        assert!(found.iter().any(|r| r.kind == ReportKind::Crash));
        let (text, truncated) = read_limited(&dir.join("Player.log"), 5, 3).unwrap();
        assert_eq!((text.as_str(), truncated), ("basla\n\nson", true));
        std::fs::remove_dir_all(dir).unwrap();
    }
}
