//! "Use This Instead" veritabanı (Mlie, MIT): bırakılan modların yerini alan yeni modlar.
//! Günde bir indirilir; internet yoksa son kopya kullanılır.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::Read;
use std::path::PathBuf;
use std::time::Duration;

const URL: &str = "https://raw.githubusercontent.com/emipa606/UseThisInstead/main/replacements.json.gz";
const MAX_AGE: Duration = Duration::from_secs(24 * 60 * 60);

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all(deserialize = "camelCase"))]
pub struct Replacement {
    #[serde(rename(deserialize = "newWorkshopId"))]
    pub id: String,
    #[serde(rename(deserialize = "newName"))]
    pub name: String,
    #[serde(rename(deserialize = "newAuthor"), default)]
    pub author: String,
    #[serde(rename(deserialize = "newPackageId"), default)]
    pub package_id: String,
    #[serde(rename(deserialize = "newVersions"), default)]
    pub versions: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Rule {
    old_workshop_id: String,
    #[serde(flatten)]
    new: Replacement,
}

#[derive(Deserialize)]
struct RawFile {
    rules: Vec<serde_json::Value>,
}

fn parse(gz: &[u8]) -> Result<HashMap<String, Replacement>, String> {
    let mut text = String::new();
    flate2::read::GzDecoder::new(gz).take(64 * 1024 * 1024).read_to_string(&mut text).map_err(|e| e.to_string())?;
    let raw: RawFile = serde_json::from_str(text.trim_start_matches('\u{feff}')).map_err(|e| e.to_string())?;
    let mut map: HashMap<String, Replacement> = raw
        .rules
        .into_iter()
        // Elle tutulan listede alanı boş (null) kayıtlar var; biri okunmuyor diye liste atılmaz.
        .filter_map(|rule| serde_json::from_value::<Rule>(rule).ok())
        .map(|r| (r.old_workshop_id, r.new))
        .collect();
    // Zincirde (A → B → C) doğrudan sonuncuya gidilir; döngü varsa ilk öneri kalır.
    let first = map.clone();
    for (old, new) in &mut map {
        let mut seen = vec![old.clone(), new.id.clone()];
        while let Some(next) = first.get(&new.id).filter(|n| !seen.contains(&n.id)) {
            seen.push(next.id.clone());
            *new = next.clone();
        }
    }
    Ok(map)
}

fn cache_file() -> Option<PathBuf> {
    super::safe_path::ensure_app_data_dir().map(|d| d.join("replacements.json.gz"))
}

async fn load() -> Result<HashMap<String, Replacement>, String> {
    let path = cache_file();
    let fresh = path.as_ref().is_some_and(|p| {
        std::fs::metadata(p).and_then(|m| m.modified()).is_ok_and(|t| t.elapsed().unwrap_or_default() < MAX_AGE)
    });
    let cached = || path.as_ref().and_then(|p| std::fs::read(p).ok()).and_then(|b| parse(&b).ok());
    if let Some(map) = fresh.then(cached).flatten() {
        return Ok(map);
    }
    let download = async {
        let response = crate::net::send(crate::net::client()?.get(URL), "Yeni sürüm listesi").await?;
        response.bytes().await.map_err(|e| crate::net::explain(&e))
    };
    match download.await.and_then(|bytes| parse(&bytes).map(|map| (map, bytes))) {
        Ok((map, bytes)) => {
            if let Some(Err(e)) = path.as_ref().map(|p| std::fs::write(p, bytes)) {
                eprintln!("[replacements] {e}");
            }
            Ok(map)
        }
        Err(e) => cached().ok_or(e),
    }
}

/// Verilen Atölye kimliklerinden yerini yenisi alanlar.
#[tauri::command]
pub async fn mod_replacements(ids: Vec<String>) -> Result<HashMap<String, Replacement>, String> {
    let all = load().await?;
    Ok(ids.into_iter().filter_map(|id| Some((id.clone(), all.get(&id)?.clone()))).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn follows_chains_and_survives_loops() {
        let rule = |a: &str, b: &str| format!(r#"{{"oldWorkshopId":"{a}","oldName":"x","newWorkshopId":"{b}","newName":"N{b}","newVersions":["1.6"]}}"#);
        let json = format!("\u{feff}{{\"version\":\"x\",\"rules\":[{{\"oldWorkshopId\":null}},{},{},{},{}]}}", rule("1", "2"), rule("2", "3"), rule("8", "9"), rule("9", "8"));
        let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        gz.write_all(json.as_bytes()).unwrap();
        let map = parse(&gz.finish().unwrap()).unwrap();
        assert_eq!((map["1"].id.as_str(), map["1"].name.as_str()), ("3", "N3"));
        assert_eq!((map["8"].id.as_str(), map["9"].id.as_str()), ("9", "8"));
    }

    #[tokio::test]
    #[ignore = "ağ gerekir"]
    async fn live_replacements() {
        let found = mod_replacements(vec!["3513789221".into(), "2009463077".into()]).await.unwrap();
        println!("{found:?}");
        assert!(found["3513789221"].name.contains("HugsLib"));
        assert!(!found.contains_key("2009463077"));
    }
}
