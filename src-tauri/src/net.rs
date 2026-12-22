//! Steam ve Google istekleri için ortak istemci, yeniden deneme ve anlaşılır hata metni.

use std::sync::OnceLock;
use std::time::Duration;

const UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
const ATTEMPTS: u32 = 4;

/// Tek istemci: açık bağlantı yeniden kullanılır, her istek yeni TLS el sıkışması yapmaz.
pub fn client() -> Result<reqwest::Client, String> {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    if let Some(client) = CLIENT.get() {
        return Ok(client.clone());
    }
    let client = reqwest::Client::builder()
        .user_agent(UA)
        .timeout(Duration::from_secs(20))
        .connect_timeout(Duration::from_secs(8))
        .build()
        .map_err(|e| format!("HTTP istemcisi oluşturulamadı: {}", explain(&e)))?;
    Ok(CLIENT.get_or_init(|| client).clone())
}

/// reqwest yalnız "istek gönderilemedi" der; asıl neden (DNS, TLS, kopma) iç hatalardadır.
pub fn explain(error: &reqwest::Error) -> String {
    let mut text = error.to_string();
    let mut source = std::error::Error::source(error);
    while let Some(e) = source {
        text.push_str(&format!(": {e}"));
        source = e.source();
    }
    text
}

/// Bağlantı kopması ve geçici sunucu hatası yeniden denenir; 404 gibi kesin yanıtlar denenmez.
pub async fn send(request: reqwest::RequestBuilder, context: &str) -> Result<reqwest::Response, String> {
    let mut attempt = 1;
    loop {
        let copy = request.try_clone().ok_or_else(|| format!("{context}: istek yinelenemiyor"))?;
        let error = match copy.send().await.and_then(|r| r.error_for_status()) {
            Ok(response) => return Ok(response),
            Err(e) => e,
        };
        let temporary = error.status().is_none_or(|s| s.is_server_error() || s == reqwest::StatusCode::TOO_MANY_REQUESTS);
        if !temporary || attempt == ATTEMPTS {
            return Err(format!("{context}: {}", explain(&error)));
        }
        tokio::time::sleep(Duration::from_millis(400 * u64::from(attempt))).await;
        attempt += 1;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[tokio::test]
    async fn dropped_connections_are_retried_and_final_answers_are_not() {
        let server = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", server.local_addr().unwrap());
        let hits = tokio::spawn(async move {
            for i in 0..4 {
                let (mut socket, _) = server.accept().await.unwrap();
                let _ = socket.read(&mut [0; 1024]).await;
                match i {
                    0 | 1 => drop(socket),
                    2 => socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok").await.unwrap(),
                    _ => socket.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await.unwrap(),
                }
            }
        });
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        assert_eq!(send(client.get(&url), "x").await.unwrap().text().await.unwrap(), "ok");
        assert!(send(client.get(&url), "Deneme").await.unwrap_err().contains("404"));
        hits.await.unwrap();
    }
}
