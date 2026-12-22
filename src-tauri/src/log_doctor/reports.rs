//! RimWorld'ün hata kayıtlarını bulur: `Player.log`, `Player-prev.log` ve Unity çökme klasörleri.

use crate::mod_engine::safe_path;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

/// Kayıt dosyası onlarca GB olabilir; yalnız başı (yükleme hataları) ve sonu (çökme anı) okunur.
const HEAD_BYTES: u64 = 12 * 1024 * 1024;
const TAIL_BYTES: u64 = 4 * 1024 * 1024;
const GAME_DIR: &str = "Ludeon Studios/RimWorld by Ludeon Studios";

#[derive(serde::Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum ReportKind {
    Current,
    Previous,
    Crash,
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

pub fn list() -> Vec<Report> {
    let dirs = log_dirs();
    // Unity 2022 ve öncesi kayıt klasörünü, sonrası geçici klasörü kullanır.
    let mut crash_roots: Vec<PathBuf> = dirs.iter().map(|d| d.join("Crashes")).collect();
    if cfg!(windows) {
        crash_roots.push(std::env::temp_dir().join(GAME_DIR).join("Crashes"));
    }
    collect(&dirs, &crash_roots)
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
