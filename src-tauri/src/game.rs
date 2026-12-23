//! Oyunun kendisi: hangi dosyayla açılır, kurulu sürümü nedir, şu an açık mı?
//!
//! RimWorld 1.7 Unity'den kendi motoruna geçti ve `RimWorldWin64.exe` yerine `RimWorld.exe` ile açılır.
//! Güncellenen klasörde eskisi de kalır ve hâlâ 1.6'yı açar; seçim bu yüzden `Version.txt`'e göredir.

use crate::mod_engine::safe_path;
use std::path::{Path, PathBuf};
use std::process::Child;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant, SystemTime};
use tauri::Emitter;

const NEW: [&str; 2] = if cfg!(target_os = "linux") { ["RimWorld", "RimWorld.exe"] } else { ["RimWorld.exe", "RimWorld"] };
const OLD: [&str; 4] = if cfg!(target_os = "linux") {
    ["RimWorldLinux64", "RimWorldLinux", "RimWorldWin64.exe", "RimWorldWin.exe"]
} else {
    ["RimWorldWin64.exe", "RimWorldWin.exe", "RimWorldLinux64", "RimWorldLinux"]
};

fn is_named(path: &Path, names: &[&str]) -> bool {
    path.file_name().is_some_and(|f| names.iter().any(|n| f.eq_ignore_ascii_case(n)))
}

/// Oyunun dosya adlarından biri mi?
pub(crate) fn is_exe_name(path: &Path) -> bool {
    is_named(path, &NEW) || is_named(path, &OLD)
}

/// `Version.txt`'in ilk satırı: "1.7.5028 rev893".
fn version_line(dir: &Path) -> Option<String> {
    let text = std::fs::read_to_string(dir.join("Version.txt")).ok()?;
    let line = text.trim_start_matches('\u{feff}').lines().next()?.trim().to_string();
    crate::mod_engine::xml_parser::minor_version(&line).map(|_| line)
}

/// Kurulu sürüm yeni motorla mı çalışır? Sürüm okunamazsa `None`.
fn is_new_engine(dir: &Path) -> Option<bool> {
    let version = crate::mod_engine::xml_parser::minor_version(&version_line(dir)?)?;
    let (major, minor) = version.split_once('.')?;
    Some((major.parse::<u32>().ok()?, minor.parse::<u32>().ok()?) >= (1, 7))
}

/// Klasördeki oyunu açan dosya.
pub(crate) fn find_exe(dir: &Path) -> Option<PathBuf> {
    let (first, second): (&[&str], &[&str]) = if is_new_engine(dir) == Some(false) { (&OLD, &NEW) } else { (&NEW, &OLD) };
    first.iter().chain(second).map(|name| dir.join(name)).find(|p| p.is_file())
}

/// Ayardaki dosya oyunun güncellenmesiyle eskidiyse yerine geçeni, yoksa kendisini verir.
fn current_exe(path: &Path) -> PathBuf {
    let stale = || {
        let dir = path.parent()?;
        let outdated = !path.is_file() || (is_named(path, &OLD) && is_new_engine(dir) == Some(true));
        if outdated { find_exe(dir) } else { None }
    };
    stale().unwrap_or_else(|| path.to_path_buf())
}

#[tauri::command]
pub fn current_game_exe(path: String) -> String {
    current_exe(Path::new(path.trim())).to_string_lossy().into_owned()
}

/// Dosya gerçekten bir RimWorld kurulumunu açıyor mu?
#[tauri::command]
pub fn check_game_exe(path: String) -> Result<(), String> {
    safe_path::launch_guard(&path).map(|_| ())
}

/// Kurulu oyunun tam sürümü. `ModsConfig.xml`'deki sürüm bununla uyuşmazsa oyun mod listesini sıfırlar.
#[tauri::command]
pub fn installed_game_version(mods_dir: String) -> Option<String> {
    version_line(Path::new(&mods_dir).parent()?)
}

fn is_game_process(name: &str) -> bool {
    // Linux süreç adlarını 15 harfte keser.
    let name: String = name.trim().chars().take(15).collect();
    NEW.iter().chain(&OLD).any(|n| n.chars().take(15).collect::<String>().eq_ignore_ascii_case(&name))
}

pub(crate) fn is_running() -> bool {
    if cfg!(windows) {
        let out = crate::child_env::hidden("tasklist").args(["/FO", "CSV", "/NH"]).output();
        out.is_ok_and(|o| String::from_utf8_lossy(&o.stdout).lines().any(|l| l.split('"').nth(1).is_some_and(is_game_process)))
    } else {
        std::fs::read_dir("/proc")
            .into_iter()
            .flatten()
            .flatten()
            .any(|e| {
                std::fs::read_to_string(e.path().join("comm")).is_ok_and(|n| is_game_process(&n))
                    // Kapanmış ama henüz toplanmamış süreç açık sayılmaz.
                    && !std::fs::read_to_string(e.path().join("stat")).is_ok_and(|s| s.contains(") Z "))
            })
    }
}

#[derive(serde::Serialize, Clone)]
struct GameState {
    /// "running" | "closed"
    state: &'static str,
    /// Oyun hiç açılamadan kapandı.
    failed: bool,
}

static WATCHING: AtomicBool = AtomicBool::new(false);
/// Oyunu kullanıcı kapattı; "açılamadı" sayılmaz.
static CLOSED_BY_USER: AtomicBool = AtomicBool::new(false);

/// Oyun kapanana kadar durumunu bildirir. `started`: RimUI'nin az önce başlattığı süreç.
fn watch(app: tauri::AppHandle, mut started: Option<(Child, Duration)>) {
    if WATCHING.swap(true, Ordering::SeqCst) {
        return;
    }
    std::thread::spawn(move || {
        let send = |state, failed| { let _ = app.emit("game-state", GameState { state, failed }); };
        let opened = match &mut started {
            None => true,
            Some((child, handover)) => wait_open(child, *handover),
        };
        if opened {
            send("running", false);
            // Kapanan süreç sorulmadıkça Linux'ta listede kalır; önce o sorulur.
            while started.as_mut().is_some_and(|(child, _)| matches!(child.try_wait(), Ok(None))) || is_running() {
                std::thread::sleep(Duration::from_secs(4));
            }
        }
        WATCHING.store(false, Ordering::SeqCst);
        send("closed", !opened && !CLOSED_BY_USER.swap(false, Ordering::SeqCst));
    });
}

/// Oyun kaydını yazmaya başlayınca açılmıştır. Süreç kapanıp işi başkasına devredebilir
/// (Steam üzerinden açılış, oyunun kendini yeniden başlatması); `handover` o arayı bekler.
fn wait_open(child: &mut Child, handover: Duration) -> bool {
    let start = (Instant::now(), SystemTime::now());
    let mut left: Option<Instant> = None;
    loop {
        std::thread::sleep(Duration::from_millis(500));
        if left.is_none() && !matches!(child.try_wait(), Ok(None)) {
            left = Some(Instant::now());
        }
        match left {
            None if start.0.elapsed() > Duration::from_secs(20) || crate::log_doctor::reports::written_since(start.1) => return true,
            None => {}
            Some(_) if is_running() => return true,
            Some(at) if at.elapsed() > handover => return false,
            Some(_) => {}
        }
    }
}

#[tauri::command]
pub async fn launch_game(app: tauri::AppHandle, path: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        // IS-02: yalnız doğrulanmış RimWorld kurulum dizinindeki exe çalıştırılır.
        let exe = safe_path::launch_guard(&path)?;
        crate::log_doctor::reports::archive();
        // Linux'ta Windows sürümü (Proton) doğrudan çalışmaz; Steam üzerinden başlatılır.
        let proton = cfg!(target_os = "linux") && exe.extension().is_some_and(|e| e.eq_ignore_ascii_case("exe"));
        let mut cmd = if proton {
            let mut cmd = crate::child_env::command("xdg-open");
            cmd.arg("steam://rungameid/294100");
            cmd
        } else {
            let mut cmd = crate::child_env::command(&exe);
            if let Some(dir) = exe.parent() {
                cmd.current_dir(dir);
            }
            cmd
        };
        CLOSED_BY_USER.store(false, Ordering::SeqCst);
        let child = cmd.spawn().map_err(|e| format!("Oyun başlatılamadı: {e}"))?;
        watch(app, Some((child, Duration::from_secs(if proton { 90 } else { 8 }))));
        Ok(())
    })
    .await
    .map_err(|e| format!("Task join error: {e}"))?
}

/// Oyunu zorla kapatır; donmuş oyun da kapanır. Kaydedilmemiş ilerleme kaybolur, arayüz önce sorar.
#[tauri::command]
pub async fn close_game() -> Result<(), String> {
    tokio::task::spawn_blocking(|| {
        CLOSED_BY_USER.store(true, Ordering::SeqCst);
        if cfg!(windows) {
            let mut cmd = crate::child_env::hidden("taskkill");
            cmd.args(["/F", "/T"]);
            for name in NEW.iter().chain(&OLD).filter(|n| n.ends_with(".exe")) {
                cmd.args(["/IM", name]);
            }
            // Bulunmayan adlar için de hata kodu döner; sonuç aşağıda sınanır.
            let _ = cmd.output();
        } else {
            for entry in std::fs::read_dir("/proc").into_iter().flatten().flatten() {
                if std::fs::read_to_string(entry.path().join("comm")).is_ok_and(|n| is_game_process(&n)) {
                    let _ = crate::child_env::hidden("kill").arg("-KILL").arg(entry.file_name()).output();
                }
            }
        }
        for _ in 0..20 {
            if !is_running() {
                return Ok(());
            }
            std::thread::sleep(Duration::from_millis(250));
        }
        CLOSED_BY_USER.store(false, Ordering::SeqCst);
        Err("Oyun kapatılamadı; Görev Yöneticisi'nden kapatın.".to_string())
    })
    .await
    .map_err(|e| format!("Task join error: {e}"))?
}

/// Oyun başka yerden (Heroic, Steam) açıldıysa onu da izlemeye alır.
#[tauri::command]
pub async fn watch_game(app: tauri::AppHandle) {
    let _ = tokio::task::spawn_blocking(move || {
        if !WATCHING.load(Ordering::SeqCst) && is_running() {
            watch(app, None);
        }
    })
    .await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_installed_version_decides_the_file() {
        let dir = std::env::temp_dir().join(format!("rimui_game_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("Data/Core")).unwrap();
        let (new, old) = (dir.join("RimWorld.exe"), dir.join("RimWorldWin64.exe"));
        std::fs::write(&old, "").unwrap();
        std::fs::write(dir.join("Version.txt"), "\u{feff}1.7.5028 rev893\r\n").unwrap();
        // Yenisi henüz yoksa eldeki kullanılır.
        assert_eq!(find_exe(&dir), Some(old.clone()));
        std::fs::write(&new, "").unwrap();
        assert_eq!((find_exe(&dir), current_exe(&old)), (Some(new.clone()), new.clone()));
        assert_eq!(version_line(&dir).as_deref(), Some("1.7.5028 rev893"));
        assert!(safe_path::launch_guard(&new.to_string_lossy()).is_ok());
        // 1.6'ya dönülünce geride kalan yeni dosya seçilmez; kullanıcının açık seçimine dokunulmaz.
        std::fs::write(dir.join("Version.txt"), "1.6.4633 rev1246").unwrap();
        assert_eq!((find_exe(&dir), current_exe(&new)), (Some(old), new));
        std::fs::remove_dir_all(&dir).unwrap();
        assert!(is_game_process("RimWorldWin64.e\n") && is_game_process("RimWorld.exe") && !is_game_process("RimUI") && !is_game_process("RimWorldForge"));
    }
}
