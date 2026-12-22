//! Uygulama içi güncelleme: yeni sürümü GitHub release'inden indirir, GitHub'ın
//! bildirdiği SHA-256 ile doğrular ve çalışan dosyanın yerine koyar.

use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::time::Duration;
use tauri::Emitter;

const API: &str = "https://api.github.com/repos/Pulsariums/RimUi/releases/tags/";
const ASSET_API: &str = "https://api.github.com/repos/Pulsariums/RimUi/releases/assets/";
const RETRIES: u64 = 3;
const DOWNLOAD_PREFIX: &str = "https://github.com/Pulsariums/RimUi/releases/download/";

/// Paket yöneticisiyle kurulan sürüm kendini değiştiremez; arayüz indirme sayfasını açar.
pub const UNSUPPORTED: &str = "unsupported";

#[derive(serde::Deserialize)]
struct Release {
    assets: Vec<Asset>,
}

#[derive(serde::Deserialize)]
struct Asset {
    id: u64,
    name: String,
    digest: Option<String>,
    browser_download_url: String,
}

fn asset_name(version: &str) -> String {
    if cfg!(windows) {
        format!("RimUI-{version}-windows-x64-portable.zip")
    } else {
        format!("RimUI-{version}-linux-x64.AppImage")
    }
}

/// Değiştirilecek dosya: Windows'ta çalışan exe, Linux'ta AppImage'ın kendisi.
fn target_file() -> Result<PathBuf, String> {
    if cfg!(windows) {
        std::env::current_exe().map_err(|e| e.to_string())
    } else {
        std::env::var_os("APPIMAGE").map(PathBuf::from).ok_or_else(|| UNSUPPORTED.to_string())
    }
}

fn sibling(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.file_name().unwrap_or_default().to_os_string();
    name.push(suffix);
    path.with_file_name(name)
}

/// Dosyaları yerine koyar; biri başarısız olursa değişenlerin hepsi geri alınır.
/// Çalışan exe ve yüklü DLL Windows'ta silinemez ama yeniden adlandırılabilir.
fn swap_in(files: &[(PathBuf, Vec<u8>)]) -> Result<(), String> {
    for (target, bytes) in files {
        let new = sibling(target, ".new");
        std::fs::write(&new, bytes).map_err(|e| format!("{}: {e}", new.display()))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&new, std::fs::Permissions::from_mode(0o755)).map_err(|e| e.to_string())?;
        }
    }
    let mut moved: Vec<&PathBuf> = Vec::new();
    for (target, _) in files {
        let old = sibling(target, ".old");
        let _ = std::fs::remove_file(&old);
        let had_old = target.exists();
        let result = (if had_old { std::fs::rename(target, &old) } else { Ok(()) })
            .and_then(|()| std::fs::rename(sibling(target, ".new"), target));
        if let Err(e) = result {
            if had_old && !target.exists() {
                let _ = std::fs::rename(&old, target);
            }
            for done in moved {
                let _ = std::fs::remove_file(done);
                let _ = std::fs::rename(sibling(done, ".old"), done);
            }
            for (t, _) in files {
                let _ = std::fs::remove_file(sibling(t, ".new"));
            }
            return Err(format!("{}: {e}", target.display()));
        }
        moved.push(target);
    }
    Ok(())
}

/// Önceki güncellemeden kalan `.old` dosyalarını siler (açılışta çağrılır).
pub fn cleanup() {
    if let Ok(target) = target_file() {
        let _ = std::fs::remove_file(sibling(&target, ".old"));
        let _ = std::fs::remove_file(sibling(&target.with_file_name("steam_api64.dll"), ".old"));
    }
}

fn unpack(target: &Path, data: Vec<u8>) -> Result<Vec<(PathBuf, Vec<u8>)>, String> {
    if !cfg!(windows) {
        return Ok(vec![(target.to_path_buf(), data)]);
    }
    let mut archive = zip::ZipArchive::new(std::io::Cursor::new(data)).map_err(|e| e.to_string())?;
    let mut files = Vec::new();
    for (entry, path) in [
        ("steam_api64.dll", target.with_file_name("steam_api64.dll")),
        ("RimUI.exe", target.to_path_buf()),
    ] {
        let mut bytes = Vec::new();
        let mut file = archive.by_name(entry).map_err(|e| format!("{entry}: {e}"))?;
        std::io::Read::read_to_end(&mut file, &mut bytes).map_err(|e| e.to_string())?;
        files.push((path, bytes));
    }
    Ok(files)
}

/// reqwest yalnız "istek gönderilemedi" der; asıl neden (DNS, TLS, kopma) iç hatalardadır.
fn explain(error: reqwest::Error) -> String {
    let mut text = error.to_string();
    let mut source = std::error::Error::source(&error);
    while let Some(e) = source {
        text.push_str(&format!(": {e}"));
        source = e.source();
    }
    text
}

async fn fetch(client: &reqwest::Client, url: &str, accept: &str, mut progress: impl FnMut(u64)) -> Result<Vec<u8>, String> {
    let response = client.get(url).header(reqwest::header::ACCEPT, accept).send().await;
    let mut response = response.and_then(|r| r.error_for_status()).map_err(explain)?;
    let total = response.content_length().unwrap_or(0);
    let mut data = Vec::with_capacity(total as usize);
    while let Some(chunk) = response.chunk().await.map_err(explain)? {
        data.extend_from_slice(&chunk);
        progress((data.len() as u64 * 100).checked_div(total).unwrap_or(0));
    }
    Ok(data)
}

pub async fn install(window: tauri::Window, version: String) -> Result<(), String> {
    if version.is_empty() || !version.chars().all(|c| c.is_ascii_digit() || c == '.') {
        return Err(format!("Geçersiz sürüm: {version}"));
    }
    let target = target_file()?;
    let client = reqwest::Client::builder()
        .user_agent("RimUI")
        .connect_timeout(Duration::from_secs(20))
        .read_timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| e.to_string())?;
    let url = format!("{API}v{version}");
    let mut attempt = 0;
    let release: Release = loop {
        match fetch(&client, &url, "application/vnd.github+json", |_| {}).await {
            Ok(bytes) => break serde_json::from_slice(&bytes).map_err(|e| e.to_string())?,
            Err(e) if attempt == RETRIES => return Err(e),
            Err(_) => attempt += 1,
        }
        tokio::time::sleep(Duration::from_secs(attempt)).await;
    };
    let name = asset_name(&version);
    let asset = release.assets.into_iter().find(|a| a.name == name).ok_or(UNSUPPORTED)?;
    let expected = asset
        .digest
        .as_deref()
        .and_then(|d| d.strip_prefix("sha256:"))
        .ok_or("SHA-256 bilgisi yok; kurulmadı")?
        .to_ascii_lowercase();
    if !asset.browser_download_url.starts_with(DOWNLOAD_PREFIX) {
        return Err("Beklenmeyen indirme adresi; kurulmadı".into());
    }

    // Aynı dosya iki yoldan iner: github.com kopuksa API adresi doğrudan depoya yönlendirir.
    let routes = [asset.browser_download_url.clone(), format!("{ASSET_API}{}", asset.id)];
    let mut attempt = 0;
    let data = loop {
        let mut last = 0;
        let progress = |percent: u64| {
            if percent != last {
                last = percent;
                let _ = window.emit("self-update-progress", percent);
            }
        };
        match fetch(&client, &routes[attempt as usize % 2], "application/octet-stream", progress).await {
            Ok(data) => break data,
            Err(e) if attempt == RETRIES => return Err(e),
            Err(_) => attempt += 1,
        }
        tokio::time::sleep(Duration::from_secs(attempt)).await;
    };

    tokio::task::spawn_blocking(move || {
        let actual: String = Sha256::digest(&data).iter().map(|b| format!("{b:02x}")).collect();
        if actual != expected {
            return Err("İndirilen dosya doğrulanamadı (SHA-256 uyuşmuyor); kurulmadı".to_string());
        }
        swap_in(&unpack(&target, data)?)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dir(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("rimui_update_{name}_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    /// `cargo test -- --ignored iki_indirme_yolu`: iki adres de aynı dosyayı verir, hata nedeni görünür.
    #[tokio::test]
    #[ignore]
    async fn iki_indirme_yolu() {
        let client = reqwest::Client::builder().user_agent("RimUI").build().unwrap();
        let release: Release =
            serde_json::from_slice(&fetch(&client, &format!("{API}v1.1.0"), "application/json", |_| {}).await.unwrap()).unwrap();
        let asset = release.assets.iter().find(|a| a.name.ends_with(".zip")).unwrap();
        for url in [asset.browser_download_url.clone(), format!("{ASSET_API}{}", asset.id)] {
            let data = fetch(&client, &url, "application/octet-stream", |_| {}).await.unwrap();
            let hash: String = Sha256::digest(&data).iter().map(|b| format!("{b:02x}")).collect();
            assert_eq!(Some(format!("sha256:{hash}")), asset.digest);
        }
        println!("{}", fetch(&client, "https://yok.invalid/", "*/*", |_| {}).await.unwrap_err());
    }

    #[test]
    fn swap_replaces_and_keeps_old() {
        let d = dir("swap");
        let app = d.join("app");
        std::fs::write(&app, "eski").unwrap();
        swap_in(&[(app.clone(), b"yeni".to_vec())]).unwrap();
        assert_eq!(std::fs::read(&app).unwrap(), b"yeni");
        assert_eq!(std::fs::read(sibling(&app, ".old")).unwrap(), b"eski");
        assert!(!sibling(&app, ".new").exists());
        std::fs::remove_dir_all(d).unwrap();
    }

    #[test]
    fn swap_rolls_back_when_second_file_fails() {
        let d = dir("rollback");
        let first = d.join("a.dll");
        std::fs::write(&first, "eski").unwrap();
        // `.old` yerinde silinemeyen dolu bir klasör: ikinci dosyanın takası başarısız olur.
        let second = d.join("app");
        std::fs::write(&second, "eski").unwrap();
        let blocker = sibling(&second, ".old");
        std::fs::create_dir_all(blocker.join("x")).unwrap();
        assert!(swap_in(&[(first.clone(), b"yeni".to_vec()), (second.clone(), b"yeni".to_vec())]).is_err());
        assert_eq!(std::fs::read(&first).unwrap(), b"eski");
        assert_eq!(std::fs::read(&second).unwrap(), b"eski");
        std::fs::remove_dir_all(d).unwrap();
    }
}
