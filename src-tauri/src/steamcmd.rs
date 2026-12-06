//! SteamCMD yönetimi: tespit, otomatik kurulum ve workshop indirme.
//!
//! İndirme hattı:
//!   steamcmd +force_install_dir <steamcmd_klasörü> +login anonymous
//!           +workshop_download_item 294100 <mod_id> +quit
//!
//! ÖNEMLİ: workshop_download_item dosyaları <force_install_dir>/steamapps/
//! workshop/content/294100/<id> altına indirir — RimWorld orayı görmez.
//! Bu yüzden indirme sonrası klasör Mods köküne taşınır.
//!
//! force_install_dir, dokümana göre login'den ÖNCE gelmelidir.

use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};
use serde::{Deserialize, Serialize};
use tauri::Emitter;

/// Programın içine gömülü SteamCMD bootstrap arşivi (757 KB).
/// İlk çalıştırmada SteamCMD kendini günceller; bu yalnız başlangıç dosyalarını sağlar.
const STEAMCMD_ZIP_EMBEDDED: &[u8] = include_bytes!("../resources/steamcmd.zip");
const APP_ID: &str = "294100";
/// Yanıt vermeyen SteamCMD süreci bu süre sonunda öldürülür.
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(60 * 30);

/// Native Steam (`steamworks_dl`) yolu için tek uçuş: aynı hedefi iki indirme ezmesin.
/// SteamCMD yolu bu kilidi kullanmaz; orada `acquire_steamcmd_slot` sayacı vardır.
static DOWNLOAD_GUARD: Mutex<()> = Mutex::new(());

/// İndirme kilidini bekletmeden alır; ikinci eşzamanlı istek hata alır.
pub(crate) fn try_download_guard() -> Result<MutexGuard<'static, ()>, String> {
    DOWNLOAD_GUARD
        .try_lock()
        .map_err(|_| "Zaten bir Steam indirmesi sürüyor; lütfen bitmesini bekleyin.".to_string())
}

/// Eşzamanlı SteamCMD indirme sayacı ve sınırı (varsayılan 3, aralık 1-100).
/// Native Steam yolu (`steamworks_dl`) bu sayacı kullanmaz; orada tek uçuş korunur.
static STEAMCMD_ACTIVE: Mutex<usize> = Mutex::new(0);
static STEAMCMD_CV: Condvar = Condvar::new();
static STEAMCMD_MAX: AtomicUsize = AtomicUsize::new(3);

/// Ayarlardan gelen eşzamanlı SteamCMD indirme sayısı (1-100).
pub fn set_download_concurrency(max: usize) {
    STEAMCMD_MAX.store(max.clamp(1, 100), Ordering::SeqCst);
    STEAMCMD_CV.notify_all();
}

/// Alınan indirme slotu; bırakılması Drop ile sayacı düşürür.
struct SteamcmdSlot;

impl Drop for SteamcmdSlot {
    fn drop(&mut self) {
        let mut active = STEAMCMD_ACTIVE.lock().unwrap_or_else(|e| e.into_inner());
        *active = active.saturating_sub(1);
        STEAMCMD_CV.notify_one();
    }
}

/// Boş slot kalana kadar bekler (üst sınır 100).
fn acquire_steamcmd_slot() -> SteamcmdSlot {
    let max = STEAMCMD_MAX.load(Ordering::SeqCst).clamp(1, 100);
    let mut active = STEAMCMD_ACTIVE.lock().unwrap_or_else(|e| e.into_inner());
    while *active >= max {
        active = STEAMCMD_CV.wait(active).unwrap_or_else(|e| e.into_inner());
    }
    *active += 1;
    SteamcmdSlot
}

/// Mod kimliğini yalnız ASCII rakamlardan oluşacak şekilde doğrular.
/// `+quit`, `-1`, boşluk ve sayısal olmayan girdiler reddedilir.
pub(crate) fn normalize_mod_id(mod_id: &str) -> Result<String, String> {
    if mod_id.is_empty() || !mod_id.bytes().all(|b| b.is_ascii_digit()) {
        return Err(format!(
            "Geçersiz mod ID (yalnız sayı kabul edilir): {mod_id}"
        ));
    }
    mod_id
        .parse::<u64>()
        .map_err(|_| format!("Geçersiz mod ID (u64 aralığı dışında): {mod_id}"))?;
    Ok(mod_id.to_string())
}

#[derive(Debug, Serialize, Deserialize)]
pub struct SteamCmdResult {
    pub success: bool,
    pub output: String,
    pub error: Option<String>,
}

/// İlerleme/faz olayları (frontend: "steamcmd-progress")
#[derive(Clone, serde::Serialize)]
pub struct ProgressPayload {
    pub progress: f32,
    pub speed: String,
    pub message: String,
    /// Olayın ait olduğu mod kimliği; eşzamanlı indirmede satır eşlemesi için.
    pub mod_id: String,
}

/// steamcmd_resolve komutunun sonucu
#[derive(Debug, Serialize)]
pub struct ResolveResult {
    /// "ok" | "found_elsewhere" | "missing"
    pub status: String,
    pub path: Option<String>,
}

pub struct SteamCmdManager {
    pub executable_path: String,
}

impl SteamCmdManager {
    pub fn new(path: String) -> Self {
        Self { executable_path: path }
    }

    pub fn is_installed(&self) -> bool {
        Path::new(&self.executable_path).exists()
    }

    pub fn download_mod(&self, window: tauri::Window, mod_id: String, install_dir: String) -> Result<String, String> {
        if install_dir.trim().is_empty() {
            return Err("RimWorld Mods klasörü ayarlı değil (Ayarlar → Yol).".into());
        }
        // IS-09: kimlik argümana girmeden önce sayısal doğrulanır.
        let mod_id = normalize_mod_id(&mod_id)?;
        let exe = PathBuf::from(&self.executable_path);
        if !exe.exists() {
            return Err(format!("steamcmd.exe bulunamadı: {}", self.executable_path));
        }

        // IS-03 / eşzamanlılık: SteamCMD yolu sayaca göre N eşzamanlı çalışır;
        // native Steam yolu (`try_download_guard`) tek uçuş olarak kalır.
        let _slot = acquire_steamcmd_slot();

        // IS-03: her iş kendi benzersiz work_dir'inde indirir; ortak steamapps temizliği yok.
        let work_dir = create_work_dir(&mod_id)?;
        let result = run_steamcmd_download(&window, &exe, &work_dir, &mod_id, &install_dir);
        let _ = std::fs::remove_dir_all(&work_dir);
        result
    }

    pub fn update_mods(&self, mod_ids: Vec<String>, window: tauri::Window, install_dir: String) -> Result<Vec<(String, bool)>, String> {
        let mut results = Vec::new();
        for id in mod_ids {
            match self.download_mod(window.clone(), id.clone(), install_dir.clone()) {
                Ok(_) => results.push((id, true)),
                Err(e) => {
                    eprintln!("Mod {} güncellenirken hata oluştu: {}", id, e);
                    results.push((id, false));
                }
            }
        }
        Ok(results)
    }
}

/// Her indirme işi için benzersiz çalışma dizini üretir.
fn create_work_dir(mod_id: &str) -> Result<PathBuf, String> {
    let base = std::env::temp_dir()
        .join("RimWorldForge")
        .join("steamcmd");
    std::fs::create_dir_all(&base).map_err(|e| format!("Geçici klasör oluşturulamadı: {e}"))?;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let dir = base.join(format!("{}-{mod_id}-{stamp}", std::process::id()));
    std::fs::create_dir_all(&dir).map_err(|e| format!("Geçici klasör oluşturulamadı: {e}"))?;
    Ok(dir)
}

fn emit_progress(
    window: &tauri::Window,
    mod_id: &str,
    progress: f32,
    speed: &str,
    message: &str,
) -> Result<(), String> {
    window
        .emit("steamcmd-progress", ProgressPayload {
            progress,
            speed: speed.to_string(),
            message: message.to_string(),
            mod_id: mod_id.to_string(),
        })
        .map_err(|e| format!("Event emit failed: {e}"))
}

/// SteamCMD stdout satırından ilerleme olayı üretir.
fn emit_line_progress(window: &tauri::Window, mod_id: &str, line: &str) {
    if line.contains('%') {
        let speed_part = match (line.find('('), line.find(')')) {
            (Some(start), Some(end)) if end > start => &line[start + 1..end],
            _ => "",
        };
        let progress_val = line
            .split_whitespace()
            .find(|s| s.contains('%'))
            .and_then(|s| s.trim_end_matches('%').parse::<f32>().ok())
            .unwrap_or(0.0);
        let _ = emit_progress(window, mod_id, progress_val, speed_part, "İndiriliyor");
    } else if line.contains("Connecting") || line.contains("logging in") || line.contains("Waiting") {
        let _ = emit_progress(window, mod_id, 0.0, "", "Steam'e bağlanılıyor...");
    } else if line.contains("Extracting") || line.contains("extracting") {
        let _ = emit_progress(window, mod_id, 95.0, "", "Ayıklanıyor...");
    } else if line.contains("ERROR") || line.contains("Error!") {
        let _ = emit_progress(window, mod_id, 0.0, "", &format!("Hata: {line}"));
    }
}

/// SteamCMD'yi çalıştırır, zaman aşımıyla izler ve indirileni staging üzerinden kurar.
fn run_steamcmd_download(
    window: &tauri::Window,
    exe: &Path,
    work_dir: &Path,
    mod_id: &str,
    install_dir: &str,
) -> Result<String, String> {
    let _ = emit_progress(window, mod_id, 0.0, "", "SteamCMD başlatılıyor...");

    let mut cmd = Command::new(exe);
    // Sıra önemli: force_install_dir login'den ÖNCE gelmeli.
    cmd.arg("+force_install_dir").arg(work_dir);
    cmd.arg("+login").arg("anonymous");
    cmd.arg("+workshop_download_item")
        .arg(APP_ID)
        .arg(mod_id)
        .arg("+quit");
    cmd.current_dir(work_dir)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("SteamCMD çalıştırılamadı: {e}"))?;

    let stdout = child.stdout.take().ok_or("Stdout capture failed")?;
    let stderr = child.stderr.take();

    // stdout ayrı iş parçacığında okunur; ana iş parçacığı süreci zaman aşımıyla izler.
    let stdout_window = window.clone();
    let stdout_mod_id = mod_id.to_string();
    let stdout_thread = std::thread::spawn(move || {
        let reader = BufReader::new(stdout);
        let mut full_output = String::new();
        for line in reader.lines() {
            let Ok(line) = line else { break };
            full_output.push_str(&line);
            full_output.push('\n');
            emit_line_progress(&stdout_window, &stdout_mod_id, &line);
        }
        full_output
    });
    let stderr_thread = std::thread::spawn(move || {
        let mut s = String::new();
        if let Some(mut e) = stderr {
            use std::io::Read;
            let _ = e.read_to_string(&mut s);
        }
        s
    });

    let deadline = Instant::now() + DOWNLOAD_TIMEOUT;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = stdout_thread.join();
                    let _ = stderr_thread.join();
                    let _ = emit_progress(window, mod_id, 0.0, "", "İndirme zaman aşımı");
                    return Err(format!(
                        "SteamCMD indirmesi zaman aşımına uğradı ({} dk); süreç sonlandırıldı.",
                        DOWNLOAD_TIMEOUT.as_secs() / 60
                    ));
                }
                std::thread::sleep(Duration::from_millis(200));
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("SteamCMD süreci izlenemedi: {e}"));
            }
        }
    };

    let mut full_output = stdout_thread.join().unwrap_or_default();
    let stderr_out = stderr_thread.join().unwrap_or_default();
    if !stderr_out.trim().is_empty() {
        full_output.push_str(&stderr_out);
    }

    if status.code() != Some(0) {
        let tail: Vec<&str> = full_output
            .lines()
            .filter(|l| !l.trim().is_empty())
            .rev()
            .take(4)
            .collect();
        let tail = tail.into_iter().rev().collect::<Vec<_>>().join(" | ");
        let _ = emit_progress(window, mod_id, 0.0, "", "İndirme başarısız");
        return Err(if tail.is_empty() {
            format!(
                "SteamCMD indirme başarısız (çıkış kodu {}).",
                status.code().map(|c| c.to_string()).unwrap_or_else(|| "yok".to_string())
            )
        } else {
            format!("SteamCMD: {tail}")
        });
    }

    // IS-09: başarı = çıkış kodu 0 + beklenen içerik dizininin varlığı.
    let content_dir = workshop_content_dir(work_dir, mod_id);
    if !has_content(&content_dir) {
        return Err(format!(
            "SteamCMD çıkış kodu 0 ancak indirilen içerik bulunamadı: {}",
            content_dir.display()
        ));
    }

    let _ = emit_progress(window, mod_id, 98.0, "", "Mods klasörüne taşınıyor...");
    install_directory_staged(&content_dir, install_dir, mod_id, true)?;
    let _ = emit_progress(window, mod_id, 100.0, "", "Tamamlandı");
    Ok(full_output)
}

/// İndirilen/indirilecek içeriğin konumu (steamcmd klasör iskeleti).
fn workshop_content_dir(work_dir: &Path, mod_id: &str) -> PathBuf {
    let mut path = work_dir.to_path_buf();
    for part in ["steamapps", "workshop", "content", APP_ID, mod_id] {
        path.push(part);
    }
    path
}

fn has_content(dir: &Path) -> bool {
    std::fs::read_dir(dir)
        .map(|mut entries| entries.any(|e| e.is_ok()))
        .unwrap_or(false)
}

/// `<target>.new` staging'ini hazırlar; doğrulandıktan sonra `.old` takasıyla yerine koyar.
/// Takas başarısız olursa eski içerik geri yüklenir.
pub(crate) fn install_directory_staged(
    src: &Path,
    install_dir: &str,
    mod_id: &str,
    move_src: bool,
) -> Result<(), String> {
    let target = Path::new(install_dir).join(mod_id);
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("Mods klasörü oluşturulamadı: {e}"))?;
    }

    let new_dir = staged_sibling(&target, "new");
    let old_dir = staged_sibling(&target, "old");
    if new_dir.exists() {
        std::fs::remove_dir_all(&new_dir)
            .map_err(|e| format!("Kalıntı .new klasörü silinemedi: {e}"))?;
    }
    if old_dir.exists() {
        std::fs::remove_dir_all(&old_dir)
            .map_err(|e| format!("Kalıntı .old klasörü silinemedi: {e}"))?;
    }

    let staged = if move_src {
        match std::fs::rename(src, &new_dir) {
            Ok(()) => Ok(()),
            Err(_) => copy_dir_all(src, &new_dir),
        }
    } else {
        copy_dir_all(src, &new_dir)
    };
    staged.map_err(|e| {
        let _ = std::fs::remove_dir_all(&new_dir);
        format!("Yeni mod içeriği hazırlanamadı: {e}")
    })?;

    if !has_content(&new_dir) {
        let _ = std::fs::remove_dir_all(&new_dir);
        return Err("İndirilen içerik doğrulanamadı (staging boş).".to_string());
    }

    let had_target = target.exists();
    if had_target {
        std::fs::rename(&target, &old_dir).map_err(|e| {
            let _ = std::fs::remove_dir_all(&new_dir);
            format!("Eski mod klasörü .old konumuna taşınamadı, mevcut mod korundu: {e}")
        })?;
    }

    if let Err(e) = std::fs::rename(&new_dir, &target) {
        if had_target {
            let _ = std::fs::rename(&old_dir, &target);
        }
        let _ = std::fs::remove_dir_all(&new_dir);
        return Err(format!(
            "Yeni mod klasörü yerine konamadı, eski içerik geri yüklendi: {e}"
        ));
    }
    if had_target {
        let _ = std::fs::remove_dir_all(&old_dir);
    }
    Ok(())
}

fn staged_sibling(target: &Path, suffix: &str) -> PathBuf {
    let mut name = target.file_name().map(|n| n.to_os_string()).unwrap_or_default();
    name.push(format!(".{suffix}"));
    target.with_file_name(name)
}

fn copy_dir_all(src: &Path, dst: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dst)?;
    for entry in std::fs::read_dir(src)? {
        let entry = entry?;
        let ty = entry.file_type()?;
        let to = dst.join(entry.file_name());
        if ty.is_dir() {
            copy_dir_all(&entry.path(), &to)?;
        } else {
            std::fs::copy(entry.path(), to)?;
        }
    }
    Ok(())
}

/// Uygulamanın yönettiği SteamCMD klasörü: %LOCALAPPDATA%/RimWorldForge/steamcmd
pub fn managed_steamcmd_dir() -> Option<PathBuf> {
    std::env::var("LOCALAPPDATA")
        .ok()
        .map(|root| Path::new(&root).join("RimWorldForge").join("steamcmd"))
}

pub fn managed_steamcmd_exe() -> Option<PathBuf> {
    managed_steamcmd_dir().map(|d| d.join("steamcmd.exe"))
}

/// Cihazda kurulu steamcmd.exe'yi yaygın konumlarda arar (path ayarı bozuk olsa bile).
pub fn find_existing_steamcmd() -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(m) = managed_steamcmd_exe() {
        candidates.push(m);
    }
    for drive in ["C", "D", "E", "F", "G", "H"] {
        candidates.push(PathBuf::from(format!("{drive}:\\steamcmd\\steamcmd.exe")));
        candidates.push(PathBuf::from(format!("{drive}:\\SteamCMD\\steamcmd.exe")));
        candidates.push(PathBuf::from(format!("{drive}:\\Program Files\\steamcmd\\steamcmd.exe")));
    }
    candidates.push(PathBuf::from("C:\\Program Files (x86)\\Steam\\steamcmd.exe"));
    // Registry: HKCU\Software\Valve\Steam\SteamPath (nadiren <steam>\steamcmd.exe kurulur)
    if let Ok(out) = Command::new("reg")
        .args(["query", r"HKCU\Software\Valve\Steam", "/v", "SteamPath"])
        .output()
    {
        let s = String::from_utf8_lossy(&out.stdout);
        if let Some(line) = s.lines().find(|l| l.contains("SteamPath")) {
            if let Some(val) = line.split("REG_SZ").nth(1) {
                let val = val.trim();
                if !val.is_empty() {
                    candidates.push(Path::new(val).join("steamcmd.exe"));
                }
            }
        }
    }
    candidates.into_iter().find(|p| p.exists())
}

/// Ayarlanan yolu çözer: ok (kullanılabilir) / found_elsewhere (onarılabilir) / missing
pub fn resolve_steamcmd(configured_path: &str) -> ResolveResult {
    let cfg = configured_path.trim();
    if !cfg.is_empty() && Path::new(cfg).exists() {
        return ResolveResult { status: "ok".into(), path: Some(cfg.to_string()) };
    }
    if let Some(m) = managed_steamcmd_exe() {
        if m.exists() {
            let status = if cfg.is_empty() { "ok" } else { "found_elsewhere" };
            return ResolveResult {
                status: status.into(),
                path: Some(m.to_string_lossy().into_owned()),
            };
        }
    }
    if let Some(found) = find_existing_steamcmd() {
        return ResolveResult {
            status: "found_elsewhere".into(),
            path: Some(found.to_string_lossy().into_owned()),
        };
    }
    ResolveResult { status: "missing".into(), path: None }
}

/// Eşzamanlı ilk indirmelerin kurulum yarışını serileştiren kilit.
static SETUP_GUARD: Mutex<()> = Mutex::new(());

/// SteamCMD'yi yönetilen klasöre indirip kurar (tek tık akışı).
/// İlerlemeyi "steamcmd-progress" olayıyla iletir.
pub fn setup_steamcmd(window: &tauri::Window) -> Result<PathBuf, String> {
    let dir = managed_steamcmd_dir()
        .ok_or_else(|| "LOCALAPPDATA bulunamadı; SteamCMD yolunu Ayarlar'dan elle seçin.".to_string())?;
    let exe = dir.join("steamcmd.exe");

    // Kilit beklerken başka bir indirme kurulumu bitirdiyse yeniden kurma.
    let existed_before = exe.exists();
    let _setup = SETUP_GUARD.lock().unwrap_or_else(|e| e.into_inner());
    if !existed_before && exe.exists() {
        return Ok(exe);
    }

    std::fs::create_dir_all(&dir).map_err(|e| format!("Klasör oluşturulamadı: {e}"))?;
    let zip_path = dir.join("steamcmd.zip");

    // Önceki denemeden kalan zip kalıntısını temizle; silinemezse indirme üzerine yazar.
    let _ = std::fs::remove_file(&zip_path);

    let emit = |progress: f32, message: &str| -> Result<(), String> {
        window
            .emit("steamcmd-progress", ProgressPayload {
                progress,
                speed: String::new(),
                message: message.to_string(),
                mod_id: String::new(),
            })
            .map_err(|e| format!("Event emit failed: {e}"))
    };

    // Gömülü zip yazma + açma tek closure'da; zip başarı ve hata yollarında silinir.
    let extract_result = (|| -> Result<(), String> {
        let _ = emit(5.0, "SteamCMD gömülü paketten çıkarılıyor...");
        std::fs::write(&zip_path, STEAMCMD_ZIP_EMBEDDED)
            .map_err(|e| format!("Zip yazılamadı: {e}"))?;

        let _ = emit(20.0, "SteamCMD açılıyor...");
        let file = std::fs::File::open(&zip_path).map_err(|e| format!("Zip açılamadı: {e}"))?;
        let mut archive = zip::ZipArchive::new(file).map_err(|e| format!("Zip okunamadı: {e}"))?;
        for i in 0..archive.len() {
            let mut entry = archive.by_index(i).map_err(|e| format!("Zip girdisi okunamadı: {e}"))?;
            let Some(name) = entry.enclosed_name() else { continue };
            let out_path = dir.join(name);
            if entry.is_dir() {
                std::fs::create_dir_all(&out_path).map_err(|e| format!("Klasör oluşturulamadı: {e}"))?;
            } else {
                if let Some(parent) = out_path.parent() {
                    std::fs::create_dir_all(parent).map_err(|e| format!("Klasör oluşturulamadı: {e}"))?;
                }
                let mut out = std::fs::File::create(&out_path).map_err(|e| format!("Dosya yazılamadı: {e}"))?;
                std::io::copy(&mut entry, &mut out).map_err(|e| format!("Dosya kopyalanamadı: {e}"))?;
            }
        }
        Ok(())
    })();
    let _ = std::fs::remove_file(&zip_path);
    extract_result?;

    if !exe.exists() {
        return Err("SteamCMD arşivi açıldı ancak steamcmd.exe bulunamadı.".into());
    }

    // İlk çalıştırma: SteamCMD kendini kurar/günceller (~150 MB, yalnızca bir kez).
    // Çıktı yutulur; ilerleme süreye göre 30 → 90 arasında bildirilir.
    let _ = emit(30.0, "SteamCMD ilk kurulumu yapılıyor...");
    let mut child = Command::new(&exe)
        .arg("+quit")
        .current_dir(&dir)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("SteamCMD ilk kurulumu başlatılamadı: {e}"))?;

    let started = Instant::now();
    let bootstrap_timeout = Duration::from_secs(600);
    loop {
        match child.try_wait() {
            // Çıkış kodu önemsiz: SteamCMD bazen nonzero döner; ölçüt exe'nin varlığı.
            Ok(Some(_)) => break,
            Ok(None) => {
                let elapsed = started.elapsed();
                if elapsed >= bootstrap_timeout {
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = emit(0.0, "SteamCMD ilk kurulumu zaman aşımı");
                    let tail = tail_lines(&dir.join("logs").join("bootstrap_log.txt"), 3);
                    let detail = if tail.is_empty() {
                        "bootstrap_log.txt okunamadı veya boş.".to_string()
                    } else {
                        format!("bootstrap_log.txt son satırları: {tail}")
                    };
                    return Err(format!(
                        "SteamCMD ilk kurulumu 10 dakikada tamamlanmadı; süreç sonlandırıldı. {detail}"
                    ));
                }
                let progress =
                    30.0 + elapsed.as_secs_f32() * 60.0 / bootstrap_timeout.as_secs_f32();
                let _ = emit(progress, "SteamCMD ilk kurulumu yapılıyor...");
                std::thread::sleep(Duration::from_millis(500));
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("SteamCMD ilk kurulumu izlenemedi: {e}"));
            }
        }
    }

    // Ölçüt çıkış kodu değil, steamcmd.exe'nin varlığı.
    if !exe.exists() {
        return Err("SteamCMD ilk kurulumu tamamlandı ancak steamcmd.exe bulunamadı.".into());
    }
    let _ = emit(100.0, "SteamCMD hazır.");
    Ok(exe)
}

/// Bir dosyanın son `n` boş olmayan satırını " | " ile birleştirir; okunamazsa boş döner.
fn tail_lines(path: &Path, n: usize) -> String {
    let Ok(content) = std::fs::read_to_string(path) else {
        return String::new();
    };
    let lines: Vec<&str> = content.lines().filter(|l| !l.trim().is_empty()).collect();
    let start = lines.len().saturating_sub(n);
    lines[start..].join(" | ")
}

/// İndirme öncesi yolu garanti eder: ayar → yönetilen → cihazda tespit → otomatik kur.
pub fn ensure_steamcmd(window: &tauri::Window, configured_path: &str) -> Result<PathBuf, String> {
    let cfg = configured_path.trim();
    if !cfg.is_empty() {
        let p = PathBuf::from(cfg);
        if p.exists() {
            return Ok(p);
        }
    }
    if let Some(m) = managed_steamcmd_exe() {
        if m.exists() {
            return Ok(m);
        }
    }
    if let Some(found) = find_existing_steamcmd() {
        return Ok(found);
    }
    setup_steamcmd(window)
}
