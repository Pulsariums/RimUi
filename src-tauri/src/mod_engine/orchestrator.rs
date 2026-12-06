use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::collections::{HashMap, HashSet};
use crate::mod_engine::xml_parser::{parse_mods_config_xml, ModsConfig};

/// XML metin düğümü/öznitelik değerine girecek tüm değerleri kaçırır.
/// Tek kaçış noktası: version, activeMods ve knownExpansions üretimi buradan geçer.
fn escape_xml(value: &str) -> String {
    let mut escaped = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '&' => escaped.push_str("&amp;"),
            '<' => escaped.push_str("&lt;"),
            '>' => escaped.push_str("&gt;"),
            '"' => escaped.push_str("&quot;"),
            '\'' => escaped.push_str("&apos;"),
            _ => escaped.push(ch),
        }
    }
    escaped
}

/// RimSort mantığıyla ModsConfig.xml'in XML çıktısını üretir.
fn serialize_mods_config(config: &ModsConfig) -> String {
    let mut xml = String::new();
    xml.push_str("<?xml version=\"1.0\" encoding=\"utf-8\"?>\n");
    xml.push_str("<ModsConfigData>\n");

    // Version (RimSort: varsa yaz, yoksa boş geç)
    if let Some(ref ver) = config.version {
        xml.push_str(&format!("  <version>{}</version>\n", escape_xml(ver)));
    } else {
        xml.push_str("  <version></version>\n");
    }

    // activeMods
    xml.push_str("  <activeMods>\n");
    for m in &config.active_mods {
        xml.push_str(&format!("    <li>{}</li>\n", escape_xml(m)));
    }
    xml.push_str("  </activeMods>\n");

    // knownExpansions (RimSort: varsa yaz)
    if !config.known_expansions.is_empty() {
        xml.push_str("  <knownExpansions>\n");
        for exp in &config.known_expansions {
            xml.push_str(&format!("    <li>{}</li>\n", escape_xml(exp)));
        }
        xml.push_str("  </knownExpansions>\n");
    }

    xml.push_str("</ModsConfigData>\n");
    xml
}

/// `<path>.xml.bak` yolunu üretir (ModsConfig.xml → ModsConfig.xml.bak).
fn backup_path_for(target: &Path) -> PathBuf {
    target.with_extension("xml.bak")
}

/// `<path>.xml.tmp` yolunu üretir (ModsConfig.xml → ModsConfig.xml.tmp).
fn tmp_path_for(target: &Path) -> PathBuf {
    target.with_extension("xml.tmp")
}

/// Kimlik listelerini büyük/küçük harf duyarsız ve sıra koruyarak karşılaştırır.
/// `parse_mods_config_xml` değerleri küçük harfe çevirdiği için ham karşılaştırma yanıltıcı olur.
fn ids_equal_case_insensitive(left: &[String], right: &[String]) -> bool {
    left.len() == right.len()
        && left
            .iter()
            .zip(right.iter())
            .all(|(a, b)| a.trim().to_lowercase() == b.trim().to_lowercase())
}

/// Yazılan dosyayı parser ile geri okuyup içeriğin kaynak konfigle eşleştiğini doğrular.
fn verify_written_config(target: &Path, config: &ModsConfig) -> Result<(), String> {
    let parsed = parse_mods_config_xml(target)
        .map_err(|e| format!("Yazılan ModsConfig.xml yeniden okunamadı: {}", e))?;

    if !ids_equal_case_insensitive(&parsed.active_mods, &config.active_mods) {
        return Err(format!(
            "activeMods doğrulanamadı (beklenen {} kayıt, dosyada {})",
            config.active_mods.len(),
            parsed.active_mods.len()
        ));
    }
    if !ids_equal_case_insensitive(&parsed.known_expansions, &config.known_expansions) {
        return Err(format!(
            "knownExpansions doğrulanamadı (beklenen {} kayıt, dosyada {})",
            config.known_expansions.len(),
            parsed.known_expansions.len()
        ));
    }

    let expected_version = config.version.as_deref().unwrap_or("").trim();
    let parsed_version = parsed.version.as_deref().unwrap_or("").trim();
    if expected_version != parsed_version {
        return Err(format!(
            "version doğrulanamadı (beklenen '{}', dosyada '{}')",
            expected_version, parsed_version
        ));
    }

    Ok(())
}

/// Doğrulama başarısız olduğunda hedefi yedekten geri yükler.
/// Yedek yoksa (dosya ilk kez yazılıyordu) bozuk hedefi siler.
/// Dönen metin, hangi kurtarma yolunun uygulandığını çağırana bildirir.
fn restore_backup(target: &Path, backup: &Path) -> Result<&'static str, String> {
    if backup.exists() {
        fs::copy(backup, target)
            .map_err(|e| format!("yedek geri yüklenemedi ({:?}): {}", backup, e))?;
        Ok("Yedek geri yüklendi.")
    } else if target.exists() {
        fs::remove_file(target)
            .map_err(|e| format!("bozuk hedef silinemedi ({:?}): {}", target, e))?;
        Ok("Önceki dosya yoktu; doğrulanamayan yeni dosya silindi.")
    } else {
        Ok("Geri yüklenecek dosya yok.")
    }
}

/// Automates safe atomic writing to ModsConfig.xml.
/// Writes to a temporary `.tmp` file first, then renames it.
/// Maintains automatic backups of the last configuration.
/// RimSort mantığı: version, activeMods, knownExpansions hepsini korur.
pub fn write_mods_config_atomic<P: AsRef<Path>>(
    path: P,
    config: &ModsConfig,
) -> Result<(), String> {
    let target_path = path.as_ref();

    // Ensure parent directory exists
    if let Some(parent) = target_path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create directories: {}", e))?;
        }
    }

    let backup_path = backup_path_for(target_path);
    let tmp_path = tmp_path_for(target_path);

    // Yedek oluşturma başarısızsa yazmaya hiç başlama; hedef dosya olduğu gibi kalır.
    if target_path.exists() {
        fs::copy(target_path, &backup_path).map_err(|e| {
            format!(
                "Yedek oluşturulamadı ({:?}): {} — ModsConfig.xml yazılmadı",
                backup_path, e
            )
        })?;
    }

    // Serialize ModsConfig to XML
    let xml_content = serialize_mods_config(config);

    let write_result = (|| -> Result<(), String> {
        let mut file = File::create(&tmp_path)
            .map_err(|e| format!("Failed to create tmp file: {}", e))?;
        file.write_all(xml_content.as_bytes())
            .map_err(|e| format!("Failed to write tmp file: {}", e))?;
        file.flush().map_err(|e| format!("Failed to flush: {}", e))?;
        file.sync_all()
            .map_err(|e| format!("Failed to sync_all: {}", e))?;
        Ok(())
    })();

    if let Err(err) = write_result {
        if let Err(cleanup_err) = fs::remove_file(&tmp_path) {
            eprintln!(
                "Warning: geçici dosya temizlenemedi ({:?}): {}",
                tmp_path, cleanup_err
            );
        }
        return Err(err);
    }

    // Safely rename tmp to target
    if let Err(err) = fs::rename(&tmp_path, target_path) {
        if let Err(cleanup_err) = fs::remove_file(&tmp_path) {
            eprintln!(
                "Warning: geçici dosya temizlenemedi ({:?}): {}",
                tmp_path, cleanup_err
            );
        }
        return Err(format!("Atomic write failed on rename: {}", err));
    }

    // Rename sonrası dosyayı yeniden okuyup doğrula; başarısızsa yedeği geri yükle.
    if let Err(verify_err) = verify_written_config(target_path, config) {
        return match restore_backup(target_path, &backup_path) {
            Ok(action) => Err(format!("Yazma doğrulanamadı: {}. {}", verify_err, action)),
            Err(restore_err) => Err(format!(
                "Yazma doğrulanamadı: {}. Yedek geri yüklenemedi: {}",
                verify_err, restore_err
            )),
        };
    }

    Ok(())
}

/// RimWorld 4-Tier mantığına göre modları sırala
///
/// Bu fonksiyon mevcut sort_mods() fonksiyonuna alternatif olarak
/// RimSort'un 4-Tier + Kahn's Algorithm mantığını kullanır.
pub fn sort_rimworld_mods(
    active_package_ids: &[String],
    deps_graph: &HashMap<String, Vec<String>>,
    rev_deps_graph: &HashMap<String, Vec<String>>,
) -> Result<Vec<String>, String> {
    // Sıralı dilim aynen korunur; küme yalnız üyelik kontrolü için kurulur.
    let active_set: HashSet<String> = active_package_ids.iter().cloned().collect();

    // Mevcut aktif mod ID'lerini al
    println!(
        "RimWorld sort başlatılıyor: {} aktif mod, {} bağımlılık",
        active_set.len(),
        deps_graph.len()
    );

    match crate::mod_engine::sorter::rimworld_sort(
        &active_set,
        active_package_ids,
        deps_graph,
        rev_deps_graph,
    ) {
        Ok(sorted_ids) => {
            println!("RimWorld sort başarıyla tamamlandı: {} mod sıralandı", sorted_ids.len());
            Ok(sorted_ids)
        }
        Err(problems) => {
            // sorter iki tür problem döndürür:
            //  - gerçek döngü kenarları: (from, to)
            //  - küme doğrulama işaretleri: ("eksik"|"fazla"|"mukerrer", id)
            let mut missing: Vec<String> = Vec::new();
            let mut extra: Vec<String> = Vec::new();
            let mut duplicated: Vec<String> = Vec::new();
            let mut cycle_desc: Vec<String> = Vec::new();
            for (from, to) in problems {
                match from.as_str() {
                    "eksik" => missing.push(to),
                    "fazla" => extra.push(to),
                    "mukerrer" => duplicated.push(to),
                    _ => cycle_desc.push(format!("{} → {}", from, to)),
                }
            }

            if !missing.is_empty() || !extra.is_empty() || !duplicated.is_empty() {
                eprintln!(
                    "RimWorld sort doğrulaması başarısız: eksik {:?}, fazla {:?}, mükerrer {:?}",
                    missing, extra, duplicated
                );
                return Err(format!(
                    "Sıralama doğrulaması başarısız; ModsConfig.xml yazılmadı. Eksik: [{}], Fazla: [{}], Mükerrer: [{}]",
                    missing.join(", "),
                    extra.join(", "),
                    duplicated.join(", ")
                ));
            }

            eprintln!("RimWorld sort başarısız: döngü tespit edildi: {:?}", cycle_desc);
            Err(format!(
                "Mod bağımlılıklarında döngü tespit edildi ({} adet). Döngüler: [{}]",
                cycle_desc.len(),
                cycle_desc.join(", ")
            ))
        }
    }
}
