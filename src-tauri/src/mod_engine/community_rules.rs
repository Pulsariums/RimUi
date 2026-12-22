//! RimSort topluluğunun yükleme sırası kuralları. Çalışırken indirilir, yerelde saklanır;
//! internet yoksa son indirilen kopya kullanılır.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::RwLock;
use std::time::Duration;

const URL: &str =
    "https://raw.githubusercontent.com/RimSort/Community-Rules-Database/main/communityRules.json";
const MAX_AGE: Duration = Duration::from_secs(24 * 60 * 60);

#[derive(Debug, Clone, Default)]
pub struct Rule {
    pub load_before: Vec<String>,
    pub load_after: Vec<String>,
    pub incompatible: Vec<(String, String)>,
    pub load_top: bool,
    pub load_bottom: bool,
}

pub type CommunityRules = HashMap<String, Rule>;

static RULES: RwLock<Option<CommunityRules>> = RwLock::new(None);

/// Yüklü kurallarla çalışır; henüz yüklenmediyse boş küme verir.
pub fn with_rules<T>(f: impl FnOnce(&CommunityRules) -> T) -> T {
    let guard = RULES.read().unwrap_or_else(|e| e.into_inner());
    f(guard.as_ref().unwrap_or(&CommunityRules::new()))
}

#[derive(Deserialize)]
struct RawFile {
    rules: HashMap<String, RawRule>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct RawRule {
    load_before: HashMap<String, serde_json::Value>,
    load_after: HashMap<String, serde_json::Value>,
    incompatible_with: HashMap<String, serde_json::Value>,
    load_top: Option<RawFlag>,
    load_bottom: Option<RawFlag>,
}

#[derive(Deserialize)]
struct RawFlag {
    #[serde(default)]
    value: bool,
}

/// Açıklama veri dosyasında metin veya metin listesi olarak gelir.
fn comment(value: &serde_json::Value) -> String {
    match value.get("comment") {
        Some(serde_json::Value::String(s)) => s.trim().to_string(),
        Some(serde_json::Value::Array(a)) => {
            a.iter().filter_map(|v| v.as_str()).collect::<Vec<_>>().join(" ").trim().to_string()
        }
        _ => String::new(),
    }
}

fn parse(json: &[u8]) -> Result<CommunityRules, String> {
    let raw: RawFile = serde_json::from_slice(json).map_err(|e| e.to_string())?;
    let ids = |m: HashMap<String, serde_json::Value>| {
        let mut v: Vec<String> = m.into_keys().map(|k| k.trim().to_lowercase()).collect();
        v.sort();
        v
    };
    let on = |f: Option<RawFlag>| f.is_some_and(|f| f.value);
    Ok(raw
        .rules
        .into_iter()
        .map(|(id, r)| {
            let mut incompatible: Vec<_> =
                r.incompatible_with.iter().map(|(k, v)| (k.trim().to_lowercase(), comment(v))).collect();
            incompatible.sort();
            let rule = Rule {
                load_before: ids(r.load_before),
                load_after: ids(r.load_after),
                incompatible,
                load_top: on(r.load_top),
                load_bottom: on(r.load_bottom),
            };
            (id.trim().to_lowercase(), rule)
        })
        .collect())
}

fn cache_file() -> Option<PathBuf> {
    super::safe_path::ensure_app_data_dir().map(|d| d.join("communityRules.json"))
}

async fn download() -> Result<Vec<u8>, String> {
    let client = reqwest::Client::builder()
        .user_agent("RimUI")
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|e| e.to_string())?;
    let response = client.get(URL).send().await.and_then(|r| r.error_for_status()).map_err(|e| e.to_string())?;
    Ok(response.bytes().await.map_err(|e| e.to_string())?.to_vec())
}

/// Topluluğun bildirdiği uyumsuzluk; `note` nedenini söyler, boş olabilir.
#[derive(Serialize)]
pub struct Incompatibility {
    a: String,
    b: String,
    note: String,
}

/// Kuralları hazırlar ve topluluğun bildirdiği uyumsuzlukları döndürür.
#[tauri::command]
pub async fn load_community_rules() -> Result<Vec<Incompatibility>, String> {
    let path = cache_file();
    let fresh = path.as_ref().is_some_and(|p| {
        std::fs::metadata(p)
            .and_then(|m| m.modified())
            .is_ok_and(|t| t.elapsed().unwrap_or_default() < MAX_AGE)
    });
    let cached = || path.as_ref().and_then(|p| std::fs::read(p).ok()).and_then(|b| parse(&b).ok());

    let mut rules = if fresh { cached() } else { None };
    if rules.is_none() {
        rules = match download().await.and_then(|bytes| parse(&bytes).map(|r| (r, bytes))) {
            Ok((parsed, bytes)) => {
                if let Some(p) = &path {
                    if let Err(e) = std::fs::write(p, bytes) {
                        eprintln!("[community rules] {e}");
                    }
                }
                Some(parsed)
            }
            Err(e) => {
                eprintln!("[community rules] {e}");
                cached()
            }
        };
    }
    let rules = rules.ok_or("community rules unavailable")?;
    let list = rules
        .iter()
        .flat_map(|(a, r)| {
            r.incompatible.iter().map(|(b, note)| Incompatibility { a: a.clone(), b: b.clone(), note: note.clone() })
        })
        .collect();
    *RULES.write().unwrap_or_else(|e| e.into_inner()) = Some(rules);
    Ok(list)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn kural_dosyasi_okunur() {
        let json = br#"{"timestamp":1,"rules":{"A.Mod":{"loadAfter":{"B.Mod":{"name":["B"]}},"loadBottom":{"value":true,"comment":""},
            "incompatibleWith":{"C":{"name":"C","comment":["ayni is"]}}},"d":{}}}"#;
        let rules = parse(json).unwrap();
        let a = &rules["a.mod"];
        assert_eq!(a.load_after, ["b.mod"]);
        assert!(a.load_bottom && !a.load_top);
        assert_eq!(a.incompatible, [("c".to_string(), "ayni is".to_string())]);
        assert_eq!(rules.len(), 2);
    }

    /// `RIMUI_COMMUNITY_RULES=communityRules.json cargo test -- --ignored gercek_kural`
    #[test]
    #[ignore]
    fn gercek_kural_dosyasi() {
        let bytes = std::fs::read(std::env::var("RIMUI_COMMUNITY_RULES").unwrap()).unwrap();
        let rules = parse(&bytes).unwrap();
        println!("{} kural, {} sona", rules.len(), rules.values().filter(|r| r.load_bottom).count());
        assert!(rules.len() > 500);
    }
}
