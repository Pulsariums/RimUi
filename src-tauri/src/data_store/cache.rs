use rusqlite::{params, Connection};
use std::fs;
use std::path::Path;
use std::time::{Duration, UNIX_EPOCH};
use crate::mod_engine::xml_parser::{parse_about_xml, ModMetadata};

/// About.xml'in yanındaki (About/ veya mod kökündeki) preview görselini bulur.
/// Eski cache kayıtlarında preview_path boş kalabildiği için cache hit'te de çalışır.
fn find_preview_path(dir_path: &str) -> String {
    let dir = Path::new(dir_path);
    const PREVIEW_FILES: [&str; 8] = [
        "About/Preview.png",
        "About/preview.png",
        "About/Preview.jpg",
        "About/preview.jpg",
        "About/Preview.jpeg",
        "About/preview.jpeg",
        "Preview.png",
        "preview.png",
    ];
    for rel in PREVIEW_FILES {
        let candidate = dir.join(rel);
        if candidate.exists() {
            return candidate.to_string_lossy().to_string();
        }
    }
    String::new()
}

/// `About/About.xml` için tazelik anahtarı üretir.
/// Saniye çözünürlüklü dizin mtime'ı yerine içerik hash'i + mtime nanosaniyesi + boyut
/// karıştırılır; aynı saniye içindeki düzenlemeler de cache'i geçersiz kılar.
fn about_signature(about_path: &Path) -> Result<u64, String> {
    let metadata = fs::metadata(about_path)
        .map_err(|e| format!("About.xml meta verisi okunamadı ({:?}): {}", about_path, e))?;
    let bytes = fs::read(about_path)
        .map_err(|e| format!("About.xml içeriği okunamadı ({:?}): {}", about_path, e))?;

    // FNV-1a 64
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in &bytes {
        hash ^= *byte as u64;
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }

    let mtime_nanos: u64 = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_nanos() as u64)
        .unwrap_or(0);

    Ok(hash
        ^ mtime_nanos.rotate_left(17)
        ^ metadata.len().wrapping_mul(0x9e37_79b9_7f4a_7c15))
}

/// Bozuk JSON kolonunu mod kimliğiyle raporlar ve satırı cache miss sayar.
/// Cache miss, About.xml'in yeniden okunup satırın tazelenmesini sağlar.
fn decode_json_list(
    raw: &str,
    package_id: &str,
    column: &str,
    warnings: &mut Vec<String>,
) -> Option<Vec<String>> {
    match serde_json::from_str::<Vec<String>>(raw) {
        Ok(list) => Some(list),
        Err(err) => {
            warnings.push(format!(
                "'{}' cache satırındaki '{}' alanı bozuk JSON: {} — satır yok sayıldı, About.xml yeniden okunacak",
                package_id, column, err
            ));
            None
        }
    }
}

/// `HashMap<String, String>` kolonunu çözer; bozuk JSON boş map olarak kabul edilir
/// ve satırı cache miss saymaz (bu alanlar eksik bağımlılık akışını bozmamalı).
fn decode_json_map(
    raw: &str,
    package_id: &str,
    column: &str,
) -> std::collections::HashMap<String, String> {
    serde_json::from_str(raw).unwrap_or_else(|err| {
        eprintln!(
            "'{}' cache satırındaki '{}' alanı bozuk JSON: {} — boş kabul edildi",
            package_id, column, err
        );
        Default::default()
    })
}

/// Eski cache tablolarına eksik TEXT kolonunu ekler.
/// Tablo/kolon adları yalnız sabit değerlerdir; kullanıcı girdisi SQL'e girmez.
/// Kolon bu çağrıda eklendiyse `true`, zaten varsa `false` döner.
fn ensure_text_column(
    conn: &Connection,
    table: &str,
    column: &str,
    default_sql: &str,
) -> Result<bool, String> {
    let mut stmt = conn
        .prepare(&format!("PRAGMA table_info({})", table))
        .map_err(|e| format!("PRAGMA table_info hatası: {}", e))?;
    let exists = stmt
        .query_map([], |row| row.get::<_, String>(1))
        .map_err(|e| format!("PRAGMA okuma hatası: {}", e))?
        .filter_map(Result::ok)
        .any(|name| name == column);
    drop(stmt);
    if exists {
        return Ok(false);
    }
    conn.execute(
        &format!(
            "ALTER TABLE {} ADD COLUMN {} TEXT NOT NULL DEFAULT {}",
            table, column, default_sql
        ),
        [],
    )
    .map_err(|e| format!("{} kolonu eklenemedi: {}", column, e))?;
    Ok(true)
}

/// Tarama sonucu: modlar ve yutulmayan uyarılar.
/// `lib.rs` komutu bugün yalnız `mods` alanını kullanır; uyarılar `scan_directory_with_progress`
/// içinde konsola da yazılır. Komut imzası değiştiğinde uyarılar UI'a taşınabilir.
#[derive(Debug, Default)]
pub struct ScanReport {
    pub mods: Vec<ModMetadata>,
    pub warnings: Vec<String>,
}

/// SQLite metadata cache for super-fast scans.
/// Freshness is keyed by the About.xml content signature, not the folder mtime.
pub struct CacheEngine {
    conn: Connection,
}

impl CacheEngine {
    pub fn new<P: AsRef<Path>>(db_path: P) -> Result<Self, String> {
        let path = db_path.as_ref();
        let resolved_path = if path.is_absolute() {
            // Mutlak yol: parent dizini mevcut değilse oluştur
            if let Some(parent) = path.parent() {
                if !parent.as_os_str().is_empty() {
                    fs::create_dir_all(parent).map_err(|e| {
                        format!("Failed to create DB directory {:?}: {}", parent, e)
                    })?;
                }
            }
            path.to_path_buf()
        } else {
            let base = match std::env::var("LOCALAPPDATA") {
                Ok(local_app_data) => {
                    std::path::PathBuf::from(local_app_data).join("RimWorldModHelper")
                }
                Err(_) => std::env::temp_dir().join("RimWorldModHelper"),
            };
            fs::create_dir_all(&base)
                .map_err(|e| format!("Cache dizini oluşturulamadı ({:?}): {}", base, e))?;
            base.join(
                path.file_name()
                    .unwrap_or(std::ffi::OsStr::new("mods_cache.db")),
            )
        };

        let conn = Connection::open(&resolved_path)
            .map_err(|e| format!("SQLite error: {} (Path: {:?})", e, resolved_path))?;

        // Yazma kilidi çakışmalarında hemen hata vermek yerine bekle.
        conn.busy_timeout(Duration::from_secs(5))
            .map_err(|e| format!("SQLite busy_timeout ayarlanamadı: {}", e))?;
        // WAL: okuyucu ile yazıcının birbirini kilitlemesini azaltır.
        conn.pragma_update(None, "journal_mode", "WAL")
            .map_err(|e| format!("SQLite WAL modu açılamadı: {}", e))?;

        // Initialize table
        conn.execute(
            "CREATE TABLE IF NOT EXISTS mod_cache (
                package_id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                author TEXT NOT NULL,
                version TEXT NOT NULL DEFAULT '',
                description TEXT NOT NULL DEFAULT '',
                url TEXT NOT NULL DEFAULT '',
                preview_path TEXT NOT NULL DEFAULT '',
                supported_versions TEXT NOT NULL,
                dependencies TEXT NOT NULL,
                load_after TEXT NOT NULL,
                load_before TEXT NOT NULL,
                dir_path TEXT NOT NULL,
                modified_time INTEGER NOT NULL
            )",
            [],
        )
        .map_err(|e| format!("Failed to create table: {}", e))?;

        // Eski DB'lerde eksik olan bağımlılık eşlemesi kolonlarını ekle (tablo düşürülmez).
        // Yeni eklenen kolonların değeri `'{}'` olduğundan, eski satırlar About.xml yeniden
        // ayrıştırılana kadar boş eşlemeyle dönerdi. Bu yüzden kolon eklendiyse bir kez tüm
        // tazelik imzaları sıfırlanır: ilk tarama cache miss olur ve veri yeniden doldurulur.
        let workshop_col_added =
            ensure_text_column(&conn, "mod_cache", "dependency_workshop_ids", "'{}'")?;
        let names_col_added =
            ensure_text_column(&conn, "mod_cache", "dependency_names", "'{}'")?;
        if workshop_col_added || names_col_added {
            conn.execute("UPDATE mod_cache SET modified_time = 0", [])
                .map_err(|e| format!("Cache tazelik imzaları sıfırlanamadı: {}", e))?;
        }

        // Add index on dir_path for fast path-based cache lookups
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_mod_cache_dir_path ON mod_cache(dir_path)",
            [],
        )
        .map_err(|e| format!("Failed to create index: {}", e))?;

        Ok(Self { conn })
    }

    /// Retrieves cached mod metadata if the About.xml signature hasn't changed.
    pub fn get_mod(&self, package_id: &str, current_signature: u64) -> Option<ModMetadata> {
        let mut warnings = Vec::new();
        let result =
            self.get_mod_with_warnings(package_id, current_signature, &mut warnings);
        for warning in warnings {
            eprintln!("[cache warning] {}", warning);
        }
        result
    }

    fn get_mod_with_warnings(
        &self,
        package_id: &str,
        current_signature: u64,
        warnings: &mut Vec<String>,
    ) -> Option<ModMetadata> {
        let mut stmt = self
            .conn
            .prepare(
                "SELECT package_id, name, author, version, description, url, preview_path, supported_versions, dependencies, load_after, load_before, dependency_workshop_ids, dependency_names, dir_path, modified_time
                 FROM mod_cache WHERE package_id = ?",
            )
            .ok()?;

        let mut rows = stmt
            .query(params![package_id.trim().to_lowercase()])
            .ok()?;
        let row = rows.next().ok()??;

        let db_signature: i64 = row.get(14).ok()?;
        if db_signature as u64 != current_signature {
            return None;
        }

        let cached_package_id: String = row.get(0).ok()?;
        let supported_versions_raw: String = row.get(7).ok()?;
        let dependencies_raw: String = row.get(8).ok()?;
        let load_after_raw: String = row.get(9).ok()?;
        let load_before_raw: String = row.get(10).ok()?;
        let dependency_workshop_ids_raw: String = row.get(11).ok()?;
        let dependency_names_raw: String = row.get(12).ok()?;

        let supported_versions = decode_json_list(
            &supported_versions_raw,
            &cached_package_id,
            "supported_versions",
            warnings,
        )?;
        let dependencies =
            decode_json_list(&dependencies_raw, &cached_package_id, "dependencies", warnings)?;
        let load_after =
            decode_json_list(&load_after_raw, &cached_package_id, "load_after", warnings)?;
        let load_before =
            decode_json_list(&load_before_raw, &cached_package_id, "load_before", warnings)?;

        let dependency_workshop_ids = decode_json_map(
            &dependency_workshop_ids_raw,
            &cached_package_id,
            "dependency_workshop_ids",
        );
        let dependency_names =
            decode_json_map(&dependency_names_raw, &cached_package_id, "dependency_names");

        let dir_path: String = row.get(13).ok()?;
        let cached_preview: String = row.get(6).ok()?;
        let preview_path = if cached_preview.is_empty() {
            find_preview_path(&dir_path)
        } else {
            cached_preview
        };

        let cached_name: String = row.get(1).ok()?;
        if cached_name.trim().is_empty() {
            // Eski DLC cache kayıtlarında ad boştu; About.xml'den fallback
            // ad üretmek için satırı cache miss say.
            return None;
        }

        Some(ModMetadata {
            package_id: cached_package_id,
            name: cached_name,
            author: row.get(2).ok()?,
            version: row.get(3).ok()?,
            description: row.get(4).ok()?,
            url: row.get(5).ok()?,
            preview_path,
            supported_versions,
            dependencies,
            dependency_workshop_ids,
            dependency_names,
            load_after,
            load_before,
            dir_path,
            is_dead: false,
            is_dlc: false,
            is_external: false,
        })
    }

    /// Retrieves cached mod metadata by folder path.
    /// This allows checking the cache BEFORE parsing About.xml.
    pub fn get_mod_by_path(&self, dir_path: &str, current_signature: u64) -> Option<ModMetadata> {
        let mut warnings = Vec::new();
        let result =
            self.get_mod_by_path_with_warnings(dir_path, current_signature, &mut warnings);
        for warning in warnings {
            eprintln!("[cache warning] {}", warning);
        }
        result
    }

    fn get_mod_by_path_with_warnings(
        &self,
        dir_path: &str,
        current_signature: u64,
        warnings: &mut Vec<String>,
    ) -> Option<ModMetadata> {
        let mut stmt = self
            .conn
            .prepare(
                "SELECT package_id, name, author, version, description, url, preview_path, supported_versions, dependencies, load_after, load_before, dependency_workshop_ids, dependency_names, dir_path, modified_time
                 FROM mod_cache WHERE dir_path = ?",
            )
            .ok()?;

        let mut rows = stmt.query(params![dir_path]).ok()?;
        let row = rows.next().ok()??;

        let db_signature: i64 = row.get(14).ok()?;
        if db_signature as u64 != current_signature {
            return None;
        }

        let cached_package_id: String = row.get(0).ok()?;
        let supported_versions_raw: String = row.get(7).ok()?;
        let dependencies_raw: String = row.get(8).ok()?;
        let load_after_raw: String = row.get(9).ok()?;
        let load_before_raw: String = row.get(10).ok()?;
        let dependency_workshop_ids_raw: String = row.get(11).ok()?;
        let dependency_names_raw: String = row.get(12).ok()?;

        let supported_versions = decode_json_list(
            &supported_versions_raw,
            &cached_package_id,
            "supported_versions",
            warnings,
        )?;
        let dependencies =
            decode_json_list(&dependencies_raw, &cached_package_id, "dependencies", warnings)?;
        let load_after =
            decode_json_list(&load_after_raw, &cached_package_id, "load_after", warnings)?;
        let load_before =
            decode_json_list(&load_before_raw, &cached_package_id, "load_before", warnings)?;

        let dependency_workshop_ids = decode_json_map(
            &dependency_workshop_ids_raw,
            &cached_package_id,
            "dependency_workshop_ids",
        );
        let dependency_names =
            decode_json_map(&dependency_names_raw, &cached_package_id, "dependency_names");

        let cached_dir_path: String = row.get(13).ok()?;
        let cached_preview: String = row.get(6).ok()?;
        let preview_path = if cached_preview.is_empty() {
            find_preview_path(&cached_dir_path)
        } else {
            cached_preview
        };

        let cached_name: String = row.get(1).ok()?;
        if cached_name.trim().is_empty() {
            // Eski DLC cache kayıtlarında ad boştu; About.xml'den fallback
            // ad üretmek için satırı cache miss say.
            return None;
        }

        Some(ModMetadata {
            package_id: cached_package_id,
            name: cached_name,
            author: row.get(2).ok()?,
            version: row.get(3).ok()?,
            description: row.get(4).ok()?,
            url: row.get(5).ok()?,
            preview_path,
            supported_versions,
            dependencies,
            dependency_workshop_ids,
            dependency_names,
            load_after,
            load_before,
            dir_path: cached_dir_path,
            is_dead: false,
            is_dlc: false,
            is_external: false,
        })
    }

    /// Saves or updates the metadata in the cache DB.
    pub fn set_mod(&self, metadata: &ModMetadata, signature: u64) -> Result<(), String> {
        let supported_versions = serde_json::to_string(&metadata.supported_versions)
            .map_err(|e| format!("supported_versions serileştirilemedi: {}", e))?;
        let dependencies = serde_json::to_string(&metadata.dependencies)
            .map_err(|e| format!("dependencies serileştirilemedi: {}", e))?;
        let load_after = serde_json::to_string(&metadata.load_after)
            .map_err(|e| format!("load_after serileştirilemedi: {}", e))?;
        let load_before = serde_json::to_string(&metadata.load_before)
            .map_err(|e| format!("load_before serileştirilemedi: {}", e))?;
        let dependency_workshop_ids = serde_json::to_string(&metadata.dependency_workshop_ids)
            .map_err(|e| format!("dependency_workshop_ids serileştirilemedi: {}", e))?;
        let dependency_names = serde_json::to_string(&metadata.dependency_names)
            .map_err(|e| format!("dependency_names serileştirilemedi: {}", e))?;

        self.conn.execute(
            "INSERT OR REPLACE INTO mod_cache
             (package_id, name, author, version, description, url, preview_path, supported_versions, dependencies, load_after, load_before, dependency_workshop_ids, dependency_names, dir_path, modified_time)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            params![
                metadata.package_id.to_lowercase(),
                metadata.name,
                metadata.author,
                metadata.version,
                metadata.description,
                metadata.url,
                metadata.preview_path,
                supported_versions,
                dependencies,
                load_after,
                load_before,
                dependency_workshop_ids,
                dependency_names,
                metadata.dir_path,
                signature as i64
            ],
        )
        .map_err(|e| format!("SQLite cache save error: {}", e))?;

        Ok(())
    }

    /// Scans a directory of mods, utilizing the database cache for extremely fast subsequent reads.
    /// Optimized: checks cache by dir_path BEFORE parsing About.xml.
    pub fn scan_directory<P: AsRef<Path>>(&self, mods_dir: P) -> Result<Vec<ModMetadata>, String> {
        Ok(self.scan_directory_report(mods_dir, |_, _| {})?.mods)
    }

    /// scan_directory'nin ilerleme bildirimli sürümü.
    /// Her mod işlendiğinde `progress(islenen, toplam)` çağrılır (frontend skeleton'ı besler).
    /// Uyarılar (bozuk cache satırı, yazılamayan cache kaydı, atlanan mod) konsola yazılır.
    pub fn scan_directory_with_progress<P, F>(
        &self,
        mods_dir: P,
        progress: F,
    ) -> Result<Vec<ModMetadata>, String>
    where
        P: AsRef<Path>,
        F: FnMut(usize, usize),
    {
        let report = self.scan_directory_report(mods_dir, progress)?;
        for warning in &report.warnings {
            eprintln!("[scan warning] {}", warning);
        }
        Ok(report.mods)
    }

    /// Taramayı çalıştırır ve uyarıları da döndürür.
    /// Komut katmanı `Result<Vec<ModMetadata>, String>` beklediği için mevcut giriş noktaları
    /// bunu sarmalar; uyarıları UI'a taşımak isteyen çağıran bu metodu kullanmalıdır.
    pub fn scan_directory_report<P, F>(
        &self,
        mods_dir: P,
        mut progress: F,
    ) -> Result<ScanReport, String>
    where
        P: AsRef<Path>,
        F: FnMut(usize, usize),
    {
        let mut report = ScanReport::default();
        let dir = mods_dir.as_ref();

        if !dir.exists() || !dir.is_dir() {
            return Ok(report);
        }

        // 1. GEÇİŞ: About.xml içeren mod klasörlerini topla ve toplamı bil
        let entries = fs::read_dir(dir).map_err(|e| format!("Failed to read mods dir: {}", e))?;
        let mut candidates: Vec<std::path::PathBuf> = Vec::new();
        for entry in entries {
            match entry {
                Ok(entry) => {
                    let path = entry.path();
                    if path.is_dir() && path.join("About").join("About.xml").exists() {
                        candidates.push(path);
                    }
                }
                Err(err) => report
                    .warnings
                    .push(format!("Mods klasöründeki bir giriş okunamadı: {}", err)),
            }
        }
        let total = candidates.len();

        for (done, path) in candidates.iter().enumerate() {
            let about_path = path.join("About").join("About.xml");
            let signature = match about_signature(&about_path) {
                Ok(signature) => signature,
                Err(err) => {
                    report.warnings.push(format!(
                        "{:?} için tazelik anahtarı okunamadı: {} — mod atlandı",
                        path, err
                    ));
                    progress(done + 1, total);
                    continue;
                }
            };

            let dir_path_str = path.to_string_lossy().to_string();

            // ÖNCE: dir_path, About.xml imzasıyla birlikte cache'te ara (XML parse'ına gerek yok)
            if let Some(cached) =
                self.get_mod_by_path_with_warnings(&dir_path_str, signature, &mut report.warnings)
            {
                report.mods.push(cached);
                progress(done + 1, total);
                continue; // XML parse'ını TAMAMEN ATLA
            }

            // Cache miss veya About.xml değişmiş → About.xml parse et
            match parse_about_xml(&about_path) {
                Ok(parsed) => {
                    let mut to_cache = parsed.clone();
                    to_cache.dir_path = dir_path_str;
                    if let Err(err) = self.set_mod(&to_cache, signature) {
                        report.warnings.push(format!(
                            "'{}' cache'e yazılamadı: {}",
                            to_cache.package_id, err
                        ));
                    }
                    report.mods.push(to_cache);
                }
                Err(err) => {
                    report.warnings.push(format!(
                        "{:?} atlandı: About.xml okunamadı: {}",
                        path, err
                    ));
                }
            }
            progress(done + 1, total);
        }

        Ok(report)
    }
}
