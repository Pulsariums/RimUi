use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs::File;
use std::io::BufReader;
use std::path::Path;
use quick_xml::events::Event;
use quick_xml::Reader;

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ModMetadata {
    pub package_id: String,
    pub name: String,
    pub author: String,
    pub version: String,
    pub description: String,
    pub url: String,
    pub preview_path: String,
    pub supported_versions: Vec<String>,
    pub dependencies: Vec<String>,
    /// packageId -> Steam Workshop nümerik kimliği (About.xml'deki
    /// steamWorkshopUrl / steamcommunity indirme linklerinden çıkarılır).
    #[serde(default)]
    pub dependency_workshop_ids: HashMap<String, String>,
    /// packageId -> About.xml'deki görünen ad (displayName).
    #[serde(default)]
    pub dependency_names: HashMap<String, String>,
    pub load_after: Vec<String>,
    pub load_before: Vec<String>,
    pub dir_path: String,
    #[serde(default, rename = "isDead")]
    pub is_dead: bool,
    #[serde(default, rename = "isDlc")]
    pub is_dlc: bool,
    #[serde(default, rename = "isExternal")]
    pub is_external: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ModsConfig {
    pub active_mods: Vec<String>,
    pub version: Option<String>,
    #[serde(default)]
    pub known_expansions: Vec<String>,
}

/// Safely parses a RimWorld mod's About.xml file.
/// Handles potential format irregularities gracefully.
pub fn parse_about_xml<P: AsRef<Path>>(path: P) -> Result<ModMetadata, String> {
    let file = File::open(&path).map_err(|e| format!("Failed to open file: {}", e))?;
    let mut reader = Reader::from_reader(BufReader::new(file));

    let mut buf = Vec::new();
    let mut metadata = ModMetadata::default();
    if let Some(parent) = path.as_ref().parent() {
        if let Some(mod_dir) = parent.parent() {
            metadata.dir_path = mod_dir.to_string_lossy().to_string();
        }
    }

    // Preview resmini About.xml'in yanındaki Preview/ klasöründen bul
    if let Some(about_dir) = path.as_ref().parent() {
        let preview_paths = [
            about_dir.join("Preview.png"),
            about_dir.join("preview.png"),
            about_dir.join("Preview.jpg"),
            about_dir.join("preview.jpg"),
            about_dir.join("About").join("Preview.png"),
            about_dir.join("About").join("preview.png"),
        ];
        for p in &preview_paths {
            if p.exists() {
                metadata.preview_path = p.to_string_lossy().to_string();
                break;
            }
        }
    }

    let mut current_tag = Vec::new();
    
    // For nested lists like <supportedVersions>, <dependencies>, <loadAfter>, <loadBefore>
    let mut in_supported_versions = false;
    let mut in_dependencies = false;
    let mut in_load_after = false;
    let mut in_load_before = false;
    let mut in_url = false;
    let mut in_description = false;
    // Şu an okunan <li> içindeki bağımlılığın packageId'si (displayName ve
    // steamWorkshopUrl alanlarını bu kimliğe bağlamak için).
    let mut current_dependency_id: Option<String> = None;

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) => {
                let name = String::from_utf8_lossy(e.name().as_ref()).to_lowercase();
                current_tag.push(name.clone());
                
                match name.as_str() {
                    "supportedversions" => in_supported_versions = true,
                    "dependencies" | "moddependencies" | "moddependenciesbyversion" => {
                        in_dependencies = true
                    }
                    "loadafter" => in_load_after = true,
                    "loadbefore" => in_load_before = true,
                    "url" => in_url = true,
                    "description" => in_description = true,
                    _ => {}
                }
            }
            Ok(Event::End(ref e)) => {
                let name = String::from_utf8_lossy(e.name().as_ref()).to_lowercase();
                current_tag.pop();
                
                match name.as_str() {
                    "supportedversions" => in_supported_versions = false,
                    "dependencies" | "moddependencies" | "moddependenciesbyversion" => {
                        in_dependencies = false
                    }
                    "loadafter" => in_load_after = false,
                    "loadbefore" => in_load_before = false,
                    "url" => in_url = false,
                    "description" => in_description = false,
                    "li" => current_dependency_id = None,
                    _ => {}
                }
            }
            Ok(Event::Text(ref e)) => {
                let text = e.unescape().map(|c| c.into_owned()).unwrap_or_default();
                if text.is_empty() {
                    buf.clear();
                    continue;
                }

                if let Some(tag) = current_tag.last() {
            match tag.as_str() {
                "packageid" if !in_dependencies => {
                    metadata.package_id = text.trim().to_lowercase();
                }
                "name" => {
                    if current_tag.contains(&"author".to_string()) {
                        // Nested under <author> in some older About.xml
                    } else if current_tag.len() <= 2 {
                        metadata.name = text;
                    }
                }
                "version" if current_tag.len() <= 3 && !text.trim().is_empty() => {
                    metadata.version = text.trim().to_string();
                }
                "description" if in_description => {
                    metadata.description = text.trim().to_string();
                }
                "url" if in_url => {
                    metadata.url = text.trim().to_string();
                }
                        "author" => {
                            // If just plain text under author
                            if metadata.author.is_empty() {
                                metadata.author = text;
                            }
                        }
                        "li" => {
                            let trimmed = text.trim().to_string();
                            if !trimmed.is_empty() {
                                if in_supported_versions {
                                    metadata.supported_versions.push(trimmed);
                                } else if in_dependencies {
                                    // Sometimes dependency is a complex struct or text.
                                    // Let's check parent tags or if it's just plain text.
                                    // In RimWorld, dependency li can be: <li>packageId</li> or <li> <packageId>...
                                    let dependency = trimmed.to_lowercase();
                                    if !dependency.is_empty()
                                        && !metadata.dependencies.contains(&dependency)
                                    {
                                        metadata.dependencies.push(dependency.clone());
                                    }
                                    // Aynı li içinde gelen URL eşlemesi bu kimliğe bağlanır.
                                    if !dependency.is_empty() {
                                        current_dependency_id = Some(dependency);
                                    }
                                } else if in_load_after {
                                    metadata.load_after.push(trimmed.to_lowercase());
                                } else if in_load_before {
                                    metadata.load_before.push(trimmed.to_lowercase());
                                }
                            }
                        }
                        // If there is <packageId> inside <dependencies><li><packageId>...
                        "dependency" | "packageid" if in_dependencies => {
                            let trimmed = text.trim().to_lowercase();
                            if !trimmed.is_empty() {
                                if !metadata.dependencies.contains(&trimmed) {
                                    metadata.dependencies.push(trimmed.clone());
                                }
                                current_dependency_id = Some(trimmed);
                            }
                        }
                        "displayname" if in_dependencies => {
                            if let Some(dep) = current_dependency_id.clone() {
                                let name = text.trim().to_string();
                                if !name.is_empty() {
                                    metadata
                                        .dependency_names
                                        .entry(dep)
                                        .or_insert(name);
                                }
                            }
                        }
                        "steamworkshopurl" if in_dependencies => {
                            if let Some(dep) = current_dependency_id.clone() {
                                if let Some(id) = extract_workshop_id(&text) {
                                    metadata
                                        .dependency_workshop_ids
                                        .entry(dep)
                                        .or_insert(id);
                                }
                            }
                        }
                        "downloadurl" if in_dependencies => {
                            // GitHub sürüm linki gibi Workshop olmayan adresler atlanır;
                            // yalnız steamcommunity/CommunityFilePage linkleri eşlenir.
                            let lower = text.to_lowercase();
                            if lower.contains("steamcommunity")
                                || lower.contains("communityfilepage")
                            {
                                if let Some(dep) = current_dependency_id.clone() {
                                    if let Some(id) = extract_workshop_id(&text) {
                                        metadata
                                            .dependency_workshop_ids
                                            .entry(dep)
                                            .or_insert(id);
                                    }
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
            Ok(Event::Eof) => break,
            Err(e) => return Err(format!("XML error: {}", e)),
            _ => {}
        }
        buf.clear();
    }

    // Bağımlılık listesini temizle: boş kayıt ve modun kendi kimliği çıkar,
    // kalanlar sıralanıp mükerrerler tekilleştirilir.
    let self_package_id = metadata.package_id.clone();
    metadata
        .dependencies
        .retain(|id| !id.is_empty() && id != &self_package_id);
    metadata.dependencies.sort();
    metadata.dependencies.dedup();

    // Kendi kimliğini ve boş anahtarları eşlemelerden temizle.
    for map in [
        &mut metadata.dependency_workshop_ids,
        &mut metadata.dependency_names,
    ] {
        map.retain(|k, v| !k.is_empty() && k != &self_package_id && !v.is_empty());
    }

    // Resmî DLC About.xml'lerinde <name> yok; paket kimliği veya mod kök
    // klasörü adından okunabilir bir ad üret.
    if metadata.name.trim().is_empty() {
        metadata.name = official_display_name(&metadata.package_id)
            .map(str::to_string)
            .or_else(|| {
                path.as_ref()
                    .parent()
                    .and_then(|about_dir| about_dir.parent())
                    .and_then(|mod_root| mod_root.file_name())
                    .map(|name| name.to_string_lossy().to_string())
            })
            .filter(|name| !name.trim().is_empty())
            .unwrap_or_else(|| metadata.package_id.clone());
    }

    if metadata.package_id.is_empty() {
        return Err("Missing <packageId> in About.xml".to_string());
    }

    Ok(metadata)
}

/// Resmî RimWorld paketleri için okunabilir ad.
fn official_display_name(package_id: &str) -> Option<&'static str> {
    match package_id.trim().to_ascii_lowercase().as_str() {
        "ludeon.rimworld" => Some("Core"),
        "ludeon.rimworld.royalty" | "ludeon.royalty" => Some("Royalty"),
        "ludeon.rimworld.ideology" | "ludeon.ideology" => Some("Ideology"),
        "ludeon.rimworld.biotech" | "ludeon.biotech" => Some("Biotech"),
        "ludeon.rimworld.anomaly" | "ludeon.anomaly" => Some("Anomaly"),
        "ludeon.rimworld.odyssey" | "ludeon.odyssey" => Some("Odyssey"),
        _ => None,
    }
}

/// Bir URL içinden Steam Workshop'un nümerik kimliğini çıkarır.
/// `steam://url/CommunityFilePage/2009463077` ve
/// `https://steamcommunity.com/sharedfiles/filedetails/?id=2009463077`
/// biçimlerini kapsar; 5 haneden kısa sayı dizileri kimlik sayılmaz.
fn extract_workshop_id(url: &str) -> Option<String> {
    let bytes = url.as_bytes();
    let mut longest_start = 0usize;
    let mut longest_len = 0usize;
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i].is_ascii_digit() {
            let start = i;
            while i < bytes.len() && bytes[i].is_ascii_digit() {
                i += 1;
            }
            let len = i - start;
            if len > longest_len {
                longest_len = len;
                longest_start = start;
            }
        } else {
            i += 1;
        }
    }
    if longest_len < 5 {
        return None;
    }
    Some(url[longest_start..longest_start + longest_len].to_string())
}

/// Safely parses the active mods list from RimWorld's ModsConfig.xml.
/// RimSort mantığı: version, activeMods, knownExpansions hepsini oku.
pub fn parse_mods_config_xml<P: AsRef<Path>>(path: P) -> Result<ModsConfig, String> {
    let file = File::open(&path).map_err(|e| format!("Failed to open file: {}", e))?;
    let mut reader = Reader::from_reader(BufReader::new(file));

    let mut buf = Vec::new();
    let mut active_mods = Vec::new();
    let mut known_expansions = Vec::new();
    let mut version: Option<String> = None;
    let mut current_tag = Vec::new();
    let mut in_active_mods = false;
    let mut in_known_expansions = false;

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) => {
                let name = String::from_utf8_lossy(e.name().as_ref()).to_lowercase();
                current_tag.push(name.clone());
                match name.as_str() {
                    "activemods" => in_active_mods = true,
                    "knownexpansions" => in_known_expansions = true,
                    _ => {}
                }
            }
            Ok(Event::End(ref e)) => {
                let name = String::from_utf8_lossy(e.name().as_ref()).to_lowercase();
                current_tag.pop();
                match name.as_str() {
                    "activemods" => in_active_mods = false,
                    "knownexpansions" => in_known_expansions = false,
                    _ => {}
                }
            }
            Ok(Event::Text(ref e)) => {
                let text = e.unescape().map(|c| c.into_owned()).unwrap_or_default();
                let trimmed = text.trim().to_string();
                if trimmed.is_empty() {
                    buf.clear();
                    continue;
                }

                if let Some(tag) = current_tag.last() {
                    match tag.as_str() {
                        "version" if current_tag.len() == 2 => {
                            // <ModsConfigData><version>X</version>
                            version = Some(trimmed);
                        }
                        "li" if in_active_mods => {
                            active_mods.push(trimmed.to_lowercase());
                        }
                        "li" if in_known_expansions => {
                            known_expansions.push(trimmed.to_lowercase());
                        }
                        _ => {}
                    }
                }
            }
            Ok(Event::Eof) => break,
            Err(e) => return Err(format!("XML error in ModsConfig.xml: {}", e)),
            _ => {}
        }
        buf.clear();
    }

    Ok(ModsConfig {
        active_mods,
        version,
        known_expansions,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Her test kendi geçici klasörünü kullanır; paralel çalışan testler
    /// birbirinin dosyasını silmesin.
    fn write_temp_about(name: &str, content: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "rimui_xml_parser_{}_{}",
            std::process::id(),
            name
        ));
        std::fs::create_dir_all(&dir).expect("geçici klasör oluşturulamadı");
        let path = dir.join("About.xml");
        std::fs::write(&path, content).expect("About.xml yazılamadı");
        path
    }

    fn cleanup(path: &std::path::Path) {
        if let Some(dir) = path.parent() {
            let _ = std::fs::remove_dir_all(dir);
        }
    }

    #[test]
    fn mod_dependencies_icindeki_package_id_kendi_kimligi_ezmez() {
        let xml = r#"<?xml version="1.0" encoding="utf-8"?>
<ModMetaData>
  <packageId>test.mod</packageId>
  <name>Test Mod</name>
  <modDependencies>
    <li>
      <packageId>brrainz.harmony</packageId>
      <displayName>Harmony</displayName>
    </li>
  </modDependencies>
</ModMetaData>"#;
        let path = write_temp_about("moddependencies", xml);
        let result = parse_about_xml(&path);
        cleanup(&path);

        let metadata = result.expect("About.xml ayrıştırılmalıydı");
        assert_eq!(metadata.package_id, "test.mod");
        assert_eq!(metadata.dependencies, vec!["brrainz.harmony".to_string()]);
    }

    #[test]
    fn mod_dependencies_by_version_tum_surumleri_birlestirir() {
        let xml = r#"<?xml version="1.0" encoding="utf-8"?>
<ModMetaData>
  <packageId>test.mod</packageId>
  <name>Test Mod</name>
  <modDependenciesByVersion>
    <v1.6>
      <li><packageId>a.b</packageId></li>
    </v1.6>
    <v1.5>
      <li><packageId>c.d</packageId></li>
    </v1.5>
  </modDependenciesByVersion>
</ModMetaData>"#;
        let path = write_temp_about("byversion", xml);
        let result = parse_about_xml(&path);
        cleanup(&path);

        let metadata = result.expect("About.xml ayrıştırılmalıydı");
        assert_eq!(metadata.package_id, "test.mod");
        assert_eq!(
            metadata.dependencies,
            vec!["a.b".to_string(), "c.d".to_string()]
        );
    }

    #[test]
    fn gercek_about_xmlinden_workshop_kimligi_ve_ad_cikarilir() {
        let xml = r#"<?xml version="1.0" encoding="utf-8"?>
<ModMetaData>
  <packageId>ratys.bricksdontvanish</packageId>
  <name>Bricks Don't Vanish</name>
  <modDependencies>
    <li>
      <packageId>brrainz.harmony</packageId>
      <displayName>Harmony</displayName>
      <steamWorkshopUrl>steam://url/CommunityFilePage/2009463077</steamWorkshopUrl>
      <downloadUrl>https://github.com/pardeike/HarmonyRimWorld/releases/latest</downloadUrl>
    </li>
  </modDependencies>
</ModMetaData>"#;
        let path = write_temp_about("gercek_workshop", xml);
        let result = parse_about_xml(&path);
        cleanup(&path);

        let metadata = result.expect("About.xml ayrıştırılmalıydı");
        assert_eq!(metadata.package_id, "ratys.bricksdontvanish");
        assert_eq!(metadata.dependencies, vec!["brrainz.harmony".to_string()]);
        assert_eq!(
            metadata
                .dependency_workshop_ids
                .get("brrainz.harmony")
                .map(String::as_str),
            Some("2009463077")
        );
        assert_eq!(
            metadata
                .dependency_names
                .get("brrainz.harmony")
                .map(String::as_str),
            Some("Harmony")
        );
    }

    #[test]
    fn mod_dependencies_by_version_icinde_de_esleme_calisir() {
        let xml = r#"<?xml version="1.0" encoding="utf-8"?>
<ModMetaData>
  <packageId>test.mod</packageId>
  <name>Test Mod</name>
  <modDependenciesByVersion>
    <v1.6>
      <li>
        <packageId>a.b</packageId>
        <displayName>A B</displayName>
        <steamWorkshopUrl>https://steamcommunity.com/sharedfiles/filedetails/?id=1234567</steamWorkshopUrl>
      </li>
    </v1.6>
  </modDependenciesByVersion>
</ModMetaData>"#;
        let path = write_temp_about("byversion_esleme", xml);
        let result = parse_about_xml(&path);
        cleanup(&path);

        let metadata = result.expect("About.xml ayrıştırılmalıydı");
        assert_eq!(metadata.dependencies, vec!["a.b".to_string()]);
        assert_eq!(
            metadata
                .dependency_workshop_ids
                .get("a.b")
                .map(String::as_str),
            Some("1234567")
        );
        assert_eq!(
            metadata.dependency_names.get("a.b").map(String::as_str),
            Some("A B")
        );
    }

    #[test]
    fn ayni_bagimlilik_tek_kez_kaydedilir() {
        let xml = r#"<?xml version="1.0" encoding="utf-8"?>
<ModMetaData>
  <packageId>test.mod</packageId>
  <name>Test Mod</name>
  <modDependencies>
    <li><packageId>brrainz.harmony</packageId></li>
    <li>brrainz.harmony</li>
    <li>BRRAINZ.HARMONY</li>
  </modDependencies>
</ModMetaData>"#;
        let path = write_temp_about("dedupe", xml);
        let result = parse_about_xml(&path);
        cleanup(&path);

        let metadata = result.expect("About.xml ayrıştırılmalıydı");
        assert_eq!(metadata.package_id, "test.mod");
        assert_eq!(metadata.dependencies, vec!["brrainz.harmony".to_string()]);
    }
}
