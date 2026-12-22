//! Kurulu Atölye modlarının Steam'deki bilgileri: başlık, güncellenme zamanı, hâlâ yayında mı.
//! Uygulama verisindeki `workshop.json` dosyasında saklanır; mod silinse de kalır.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

const APP_ID: u64 = 294100;

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(default)]
pub struct Record {
    pub title: String,
    pub preview_url: String,
    pub file_size: u64,
    /// Steam etiketleri: desteklenen oyun sürümleri ve öğenin türü (Mod, Scenario…).
    pub tags: Option<Vec<String>>,
    pub time_created: u64,
    pub time_updated: u64,
    /// Öğe silinmiş, gizlenmiş veya RimWorld'e ait değilse false.
    pub available: bool,
    pub checked_at: u64,
    /// RimUI'nin indirdiği içeriğin Steam'deki zamanı; başka yolla kurulduysa 0.
    pub installed_version: u64,
}

type Records = HashMap<String, Record>;

/// Okuma-değiştirme-yazma tek sırada yürür; eşzamanlı indirmeler birbirinin kaydını ezmez.
static FILE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn path() -> Option<PathBuf> {
    Some(crate::steamcmd::managed_steamcmd_dir()?.parent()?.join("workshop.json"))
}

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

fn load(path: &Path) -> Records {
    std::fs::read_to_string(path).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
}

fn save(path: &Path, records: &Records) -> Result<(), String> {
    let text = serde_json::to_string(records).map_err(|e| e.to_string())?;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let temp = path.with_extension("json.tmp");
    std::fs::write(&temp, text).and_then(|()| std::fs::rename(&temp, path)).map_err(|e| format!("{}: {e}", path.display()))
}

/// Steam yanıtını kayda işler. Yayından kalkan modun eski bilgileri korunur.
fn merge(records: &mut Records, id: &str, d: &serde_json::Value, checked_at: u64) {
    let record = records.entry(id.to_string()).or_default();
    record.checked_at = checked_at;
    record.available = d["result"].as_u64() == Some(1) && d["consumer_app_id"].as_u64() == Some(APP_ID);
    if !record.available {
        return;
    }
    let text = |key: &str| d[key].as_str().unwrap_or("").to_string();
    record.title = text("title");
    record.preview_url = text("preview_url");
    record.file_size = d["file_size"].as_str().and_then(|s| s.parse().ok()).or_else(|| d["file_size"].as_u64()).unwrap_or(0);
    record.tags = Some(d["tags"].as_array().into_iter().flatten().filter_map(|t| Some(t["tag"].as_str()?.to_string())).collect());
    record.time_created = d["time_created"].as_u64().unwrap_or(0);
    record.time_updated = d["time_updated"].as_u64().unwrap_or(0);
}

fn valid(id: &str) -> bool {
    (6..=20).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_digit())
}

/// Kayıtları döndürür; `max_age` saniyeden eski olanları önce Steam'den tazeler.
/// Bağlantı yoksa eldeki kayıtlar döner.
pub async fn get(ids: Vec<String>, max_age: u64) -> Result<Records, String> {
    let path = path().ok_or("Uygulama veri klasörü bulunamadı")?;
    let _guard = FILE.lock().await;
    let mut records = load(&path);
    let limit = now().saturating_sub(max_age);
    let mut stale: Vec<String> = ids.iter().filter(|id| valid(id) && records.get(*id).is_none_or(|r| r.checked_at < limit || (r.available && r.tags.is_none()))).cloned().collect();
    stale.sort();
    stale.dedup();
    let mut error = None;
    if !stale.is_empty() {
        let client = crate::net::client()?;
        for chunk in stale.chunks(100) {
            match crate::workshop::fetch_details(&client, chunk).await {
                Ok(details) => {
                    for d in &details {
                        if let Some(id) = d["publishedfileid"].as_str() {
                            merge(&mut records, id, d, now());
                        }
                    }
                }
                Err(e) => {
                    error = Some(e);
                    break;
                }
            }
        }
        save(&path, &records)?;
    }
    let found: Records = ids.into_iter().filter_map(|id| Some((id.clone(), records.get(&id)?.clone()))).collect();
    match error {
        Some(e) if found.is_empty() => Err(e),
        _ => Ok(found),
    }
}

/// Kayıtlı dosya boyutu; bilinmiyorsa 0.
pub fn known_size(id: &str) -> u64 {
    path().and_then(|p| load(&p).get(id).map(|r| r.file_size)).unwrap_or(0)
}

/// İndirme bitince: içeriğin hangi Steam sürümü olduğu yazılır. Bilgi alınamazsa indirme yine geçerlidir.
pub async fn note_installed(id: &str) {
    let result = async {
        get(vec![id.to_string()], 0).await?;
        let path = path().ok_or("Uygulama veri klasörü bulunamadı")?;
        let _guard = FILE.lock().await;
        let mut records = load(&path);
        if let Some(r) = records.get_mut(id) {
            r.installed_version = r.time_updated;
        }
        save(&path, &records)
    };
    if let Err(e) = result.await {
        eprintln!("[workshop] {id} kaydı yazılamadı: {e}");
    }
}

#[tauri::command]
pub async fn workshop_records(ids: Vec<String>, max_age: u64) -> Result<Records, String> {
    get(ids, max_age).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn merges_steam_answer_and_keeps_data_of_removed_items() {
        let mut records = Records::new();
        let live = json!({"publishedfileid":"3859914593","result":1,"consumer_app_id":294100,"title":"Tabs","file_size":"2048","time_updated":50,"tags":[{"tag":"1.6"}]});
        merge(&mut records, "3859914593", &live, 10);
        records.get_mut("3859914593").unwrap().installed_version = 40;
        let r = &records["3859914593"];
        assert!(r.available && r.title == "Tabs" && r.file_size == 2048 && r.time_updated == 50 && r.tags == Some(vec!["1.6".into()]));

        merge(&mut records, "3859914593", &json!({"publishedfileid":"3859914593","result":9}), 20);
        let r = &records["3859914593"];
        assert!(!r.available && r.title == "Tabs" && r.checked_at == 20 && r.installed_version == 40);

        merge(&mut records, "1", &json!({"result":1,"consumer_app_id":4000,"title":"x"}), 1);
        assert!(!records["1"].available);
    }

    #[test]
    fn file_round_trip() {
        let path = std::env::temp_dir().join(format!("rimui_records_{}", std::process::id())).join("workshop.json");
        let records = Records::from([("123456".to_string(), Record { title: "A".into(), ..Default::default() })]);
        save(&path, &records).unwrap();
        assert_eq!(load(&path), records);
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[tokio::test]
    #[ignore = "ağ gerekir"]
    async fn live_details() {
        let client = crate::net::client().unwrap();
        let details = crate::workshop::fetch_details(&client, &["2009463077".into(), "3859914593".into(), "999999999999".into()]).await.unwrap();
        let mut records = Records::new();
        for d in &details {
            merge(&mut records, d["publishedfileid"].as_str().unwrap(), d, 1);
        }
        println!("{records:#?}");
        assert!(records["2009463077"].available && !records["999999999999"].available);
    }
}
