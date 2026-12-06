use serde::{Deserialize, Serialize};
use std::fs::{self, File};
use std::io::{BufReader, BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// Bozuk profil dosyası için hata kodu. İmza `Result<_, String>` olarak kaldığı için
/// tipli ayrım hata metninin bu önekiyle taşınır; çağıran `starts_with` ile ayırabilir.
pub const ERROR_CODE_CORRUPT_PROFILE: &str = "CORRUPT_PROFILE";

/// Aynı anda tek yazıcının profile dosyasına dokunmasını sağlar.
/// Tauri komutları ayrı thread'lerde çalıştığı için süreç içi kilit gerekir.
static PROFILE_WRITE_LOCK: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ModGroup {
    pub id: String,
    pub name: String,
    #[serde(default, rename = "modIds")]
    pub mod_ids: Vec<String>,
    #[serde(default)]
    pub expanded: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct HistoryEntry {
    pub r#type: String,
    pub changed_ids: Vec<String>,
    pub old_active_mods: Vec<String>,
    pub new_active_mods: Vec<String>,
    pub timestamp: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ModProfile {
    pub name: String,
    /// Kanonik ad `activeMods`; eski dosyalardaki `active_mods` da okunur.
    #[serde(default, alias = "active_mods")]
    pub active_mods: Vec<String>,
    #[serde(default)]
    pub groups: Option<Vec<ModGroup>>,
    #[serde(default, alias = "dead_mods")]
    pub dead_mods: Option<Vec<String>>,
    #[serde(default)]
    pub health: Option<String>,
    #[serde(default)]
    pub history: Option<Vec<HistoryEntry>>,
    #[serde(default, alias = "is_default")]
    pub is_default: Option<bool>,
    #[serde(default, alias = "created_at")]
    pub created_at: Option<u64>,
    #[serde(default, alias = "updated_at")]
    pub updated_at: Option<u64>,
}

/// `<path>.bak` yolunu üretir (profil.json → profil.json.bak).
fn backup_path_for(path: &Path) -> PathBuf {
    let mut backup = path.to_path_buf();
    let ext = match path.extension() {
        Some(ext) => format!("{}.bak", ext.to_string_lossy()),
        None => "bak".to_string(),
    };
    backup.set_extension(ext);
    backup
}

/// `<path>.tmp` yolunu üretir (profil.json → profil.json.tmp).
fn tmp_path_for(path: &Path) -> PathBuf {
    let mut tmp = path.to_path_buf();
    let ext = match path.extension() {
        Some(ext) => format!("{}.tmp", ext.to_string_lossy()),
        None => "tmp".to_string(),
    };
    tmp.set_extension(ext);
    tmp
}

/// Tek bir dosyayı okuyup JSON olarak çözer.
fn read_profile_file(path: &Path) -> Result<ModProfile, String> {
    let file = File::open(path)
        .map_err(|e| format!("Profil dosyası açılamadı ({:?}): {}", path, e))?;
    let reader = BufReader::new(file);
    serde_json::from_reader(reader)
        .map_err(|e| format!("Profil JSON'u çözülemedi ({:?}): {}", path, e))
}

/// Profile loader and saver. Handles writing and loading profiles from user-defined JSON files.
pub struct ProfileStore;

impl ProfileStore {
    pub fn load_profile<P: AsRef<Path>>(path: P) -> Result<ModProfile, String> {
        let path = path.as_ref();
        let backup = backup_path_for(path);

        // Dosya hiç yoksa ve yedek de yoksa bu "bozuk" değil "eksik"tir.
        if !path.exists() && !backup.exists() {
            return Err(format!("Profil dosyası bulunamadı: {:?}", path));
        }

        match read_profile_file(path) {
            Ok(profile) => Ok(profile),
            Err(primary_err) => {
                if !backup.exists() {
                    return Err(format!(
                        "{}: ana profil okunamadı ve yedek yok. {}",
                        ERROR_CODE_CORRUPT_PROFILE, primary_err
                    ));
                }
                match read_profile_file(&backup) {
                    Ok(profile) => {
                        eprintln!(
                            "[profile] Ana profil okunamadı ({}); yedekten kurtarıldı: {:?}",
                            primary_err, backup
                        );
                        Ok(profile)
                    }
                    Err(backup_err) => Err(format!(
                        "{}: ana profil ve yedek dosyası da okunamadı. Ana: {} | Yedek: {}",
                        ERROR_CODE_CORRUPT_PROFILE, primary_err, backup_err
                    )),
                }
            }
        }
    }

    pub fn save_profile<P: AsRef<Path>>(path: P, profile: &ModProfile) -> Result<(), String> {
        // Zehirli kilit yüzünden kaydetmeyi kalıcı olarak kilitlememek için kilidi kurtar.
        let _guard = match PROFILE_WRITE_LOCK.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };

        let path = path.as_ref();
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent)
                    .map_err(|e| format!("Klasörler oluşturulamadı: {}", e))?;
            }
        }

        // 1) Mevcut dosyayı yedekle. Yedek alınamıyorsa yazmaya başlama.
        let backup = backup_path_for(path);
        if path.exists() {
            fs::copy(path, &backup).map_err(|e| {
                format!(
                    "Profil yedeği oluşturulamadı ({:?}): {} — profil yazılmadı",
                    backup, e
                )
            })?;
        }

        // 2) Geçici dosyaya yaz, flush + sync_all ile diske indir.
        let tmp = tmp_path_for(path);
        let write_result = (|| -> Result<(), String> {
            let file = File::create(&tmp)
                .map_err(|e| format!("Geçici profil dosyası oluşturulamadı ({:?}): {}", tmp, e))?;
            {
                let mut writer = BufWriter::new(&file);
                serde_json::to_writer_pretty(&mut writer, profile)
                    .map_err(|e| format!("Profil serileştirilemedi: {}", e))?;
                writer
                    .flush()
                    .map_err(|e| format!("Geçici profil dosyası flush edilemedi: {}", e))?;
            }
            file.sync_all()
                .map_err(|e| format!("Geçici profil dosyası diske yazılamadı (sync_all): {}", e))?;
            Ok(())
        })();

        if let Err(err) = write_result {
            if let Err(cleanup_err) = fs::remove_file(&tmp) {
                eprintln!(
                    "[profile] Geçici dosya temizlenemedi ({:?}): {}",
                    tmp, cleanup_err
                );
            }
            return Err(err);
        }

        // 3) Atomik olarak hedefe taşı.
        if let Err(err) = fs::rename(&tmp, path) {
            if let Err(cleanup_err) = fs::remove_file(&tmp) {
                eprintln!(
                    "[profile] Geçici dosya temizlenemedi ({:?}): {}",
                    tmp, cleanup_err
                );
            }
            return Err(format!("Profil dosyası hedefe taşınamadı: {}", err));
        }

        Ok(())
    }
}
