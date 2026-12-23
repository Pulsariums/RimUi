//! Steam Workshop verilerini Steam topluluk sayfalarını scrape ederek çeker.
//! Anahtar (API key) gerektirmez.
//!
//! Steam, workshop browse sayfasını React ile hashed class isimleriyle render
//! eder (`.workshopItem` gibi eski sınıflar artık yok). Bu yüzden burada class
//! isimlerine DEĞİL, stabil yapısal kalıplara güvenilir:
//!   - item linki:  sharedfiles/filedetails/?id=<NUMARIK_ID>
//!   - başlık:      <img ... alt="BAŞLIK">
//!   - yazar:       >By YAZAR</a>
//!   - önizleme:    <img ... src="steamusercontent/...">
//!
//! Detay tarafı eski layout'u korur (filedetails sayfası):
//!   - yazar adı:   friendBlockContent
//!   - ekran görüntüleri: #highlight_strip img

use regex::Regex;
use serde::{Deserialize, Serialize};
use crate::net::{client, send};

const APP_ID: &str = "294100";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkshopItem {
    pub id: String,
    pub title: String,
    pub author: String,
    pub preview_url: String,
    /// Modun desteklediği en yüksek RimWorld sürümü (ör. "1.6"). Etikette yoksa boş.
    pub version: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkshopDetails {
    pub id: String,
    pub title: String,
    pub description: String,
    pub preview_url: String,
    pub screenshots: Vec<String>,
    pub author: String,
    /// Modun desteklediği en yüksek RimWorld sürümü (ör. "1.6"). Etikette yoksa boş.
    pub version: String,
    pub file_size: u64,
    pub time_updated: u64,
    pub subscriptions: u64,
    pub favorites: u64,
    pub score: f64,
    pub votes_up: u64,
    pub votes_down: u64,
}

/// HTML varlıklarını çöz (href/src metinlerindeki &amp; vb.)
fn decode_entities(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(start) = rest.find('&') {
        out.push_str(&rest[..start]);
        rest = &rest[start..];
        let decoded = rest[1..].find(';').filter(|&n| n <= 8).and_then(|n| {
            let c = match &rest[1..=n] {
                "amp" => '&',
                "quot" => '"',
                "apos" => '\'',
                "lt" => '<',
                "gt" => '>',
                "nbsp" => ' ',
                code => {
                    let code = code.strip_prefix('#')?;
                    let hex = code.strip_prefix(['x', 'X']);
                    char::from_u32(hex.map_or_else(|| code.parse(), |h| u32::from_str_radix(h, 16)).ok()?)?
                }
            };
            Some((c, n + 2))
        });
        let (c, used) = decoded.unwrap_or(('&', 1));
        out.push(c);
        rest = &rest[used..];
    }
    out + rest
}

/// Önizleme URL'ini büyüt (küçük thumb'lar yerine daha net görsel)
fn normalize_img(src: &str) -> String {
    decode_entities(src)
        .replace("imw=288&imh=162", "imw=636&imh=358")
        .replace("imw=268&imh=151", "imw=636&imh=358")
        .replace("imw=512&imh=288", "imw=636&imh=358")
}

/// GetPublishedFileDetails `tags` dizisinden en yüksek RimWorld sürüm etiketini
/// bulur (örn. "1.2", "1.5", "1.6"). Steam, RimWorld modlarının desteklediği
/// sürümleri etiket olarak döndürür; sürüm etiketi yoksa boş döner.
fn version_from_tags(tags: &serde_json::Value) -> String {
    let Ok(re) = Regex::new(r"^(\d+)\.(\d+)$") else {
        return String::new();
    };
    let mut best: Option<(u32, u32)> = None;
    if let Some(arr) = tags.as_array() {
        for t in arr {
            if let Some(tag) = t["tag"].as_str() {
                if let Some(caps) = re.captures(tag.trim()) {
                    let major: u32 = caps[1].parse().unwrap_or(0);
                    let minor: u32 = caps[2].parse().unwrap_or(0);
                    if best.map_or(true, |b| (major, minor) > b) {
                        best = Some((major, minor));
                    }
                }
            }
        }
    }
    best.map(|(maj, min)| format!("{maj}.{min}"))
        .unwrap_or_default()
}

/// Öğelerin GetPublishedFileDetails kayıtları (API tek istekte 100'e kadar kimlik kabul eder).
/// Başarısız yanıt gövdesi ayrıştırılmaz; hata çağırana döndürülür.
pub(crate) async fn fetch_details(client: &reqwest::Client, ids: &[String]) -> Result<Vec<serde_json::Value>, String> {
    let mut all = Vec::new();
    for chunk in ids.chunks(100) {
        let mut form: Vec<(String, String)> = vec![("itemcount".into(), chunk.len().to_string())];
        for (i, id) in chunk.iter().enumerate() {
            form.push((format!("publishedfileids[{i}]"), id.clone()));
        }
        let request = client
            .post("https://api.steampowered.com/ISteamRemoteStorage/GetPublishedFileDetails/v1/")
            .form(&form);
        let resp = send(request, "Atölye bilgisi isteği").await?;
        let mut json: serde_json::Value = resp
            .json()
            .await
            .map_err(|e| format!("Atölye bilgisi okunamadı: {e}"))?;
        if let Some(details) = json["response"]["publishedfiledetails"].as_array_mut() {
            all.append(details);
        }
    }
    Ok(all)
}

pub async fn search_workshop(query: &str, page: u32, section: &str, sort: &str) -> Result<Vec<WorkshopItem>, String> {
    let client = client()?;
    let section = if section.trim().is_empty() { "readytouseitems" } else { section.trim() };
    let sort = if sort.trim().is_empty() { "textsearch" } else { sort.trim() };
    // Boş aramada "alakaya göre" (textsearch) Steam'de sonuç vermiyor; öne çıkanlar
    // için trend'e düş. Kullanıcının seçtiği diğer sıralamalara dokunulmaz.
    let sort = if query.trim().is_empty() && sort == "textsearch" { "trend" } else { sort };
    // Senaryolar ayrı bölüm değil, mod bölümünün bir etiketidir.
    let (section, tag) = if section == "scenarios" { ("readytouseitems", Some("Scenario")) } else { (section, None) };
    let request = client
        .get("https://steamcommunity.com/workshop/browse/")
        .query(&[
            ("appid", APP_ID),
            ("searchtext", query),
            ("browsesort", sort),
            ("actualsort", sort),
            ("section", section),
            ("p", &page.to_string()),
            ("count", "30"),
        ])
        .query(&tag.map(|t| ("requiredtags[]", t)).into_iter().collect::<Vec<_>>());
    let resp = send(request, "Arama isteği").await?;

    let html = resp.text().await.map_err(|e| format!("Yanıt okunamadı: {e}"))?;
    let mut items = parse_search_items(&html);
    if !items.is_empty() {
        // Kartlarda "desteklediği son sürüm" gösterimi için sürüm etiketlerini
        // toplu API çağrısıyla çek (tek istek, maks. 30 ID). Gömülü JSON'dan
        // sürümü zaten dolan öğeler için gereksiz istek atılmaz.
        let ids: Vec<String> = items
            .iter()
            .filter(|i| i.version.trim().is_empty())
            .map(|i| i.id.clone())
            .collect();
        if !ids.is_empty() {
            let versions: std::collections::HashMap<String, String> = fetch_details(&client, &ids)
                .await?
                .iter()
                .filter_map(|d| Some((d["publishedfileid"].as_str()?.to_string(), version_from_tags(&d["tags"]))))
                .collect();
            for item in &mut items {
                if item.version.trim().is_empty() {
                    if let Some(v) = versions.get(&item.id) {
                        item.version.clone_from(v);
                    }
                }
            }
        }
    }
    Ok(items)
}

/// Gömülü JSON'daki kaçışlı metni çözer (`\"`, `\n`, `\uXXXX` vb.).
/// Çözülemezse ham metin döner; ayrıştırma hiçbir zaman bu yüzden patlamaz.
fn json_unescape(raw: &str) -> String {
    serde_json::from_str::<String>(&format!("\"{raw}\"")).unwrap_or_else(|_| raw.to_string())
}

/// Arama sayfasını ayrıştırır.
///
/// Önce eski yapısal link/`alt` parser'ı denenir (HTML hâlâ kartları basıyorsa).
/// Sonuç yoksa veya başlıklar boşsa, güncel sayfanın içine gömülü React Query
/// JSON'u kullanılır. Legacy sonuç korunursa JSON'dan gelen sürüm etiketleri
/// eşleşen öğelere taşınır.
fn parse_search_items(html: &str) -> Vec<WorkshopItem> {
    let legacy = parse_search_items_from_html(html);
    let legacy_complete = !legacy.is_empty() && legacy.iter().all(|i| !i.title.trim().is_empty());
    let json_items = parse_search_items_from_json(html);

    if legacy_complete {
        if json_items.is_empty() {
            return legacy;
        }
        // JSON'daki sürüm etiketlerini aynı ID'lere taşı (API çağrısını azaltır).
        let versions: std::collections::HashMap<&str, &str> = json_items
            .iter()
            .filter(|i| !i.version.trim().is_empty())
            .map(|i| (i.id.as_str(), i.version.as_str()))
            .collect();
        let mut items = legacy;
        for item in &mut items {
            if let Some(v) = versions.get(item.id.as_str()) {
                item.version = (*v).to_string();
            }
        }
        return items;
    }

    if !json_items.is_empty() {
        return json_items;
    }
    legacy
}

/// Eski/render edilmiş kart HTML'ini yapısal kalıplarla ayrıştırır
/// (link + `<img alt>` + `>By ...</a>`).
fn parse_search_items_from_html(html: &str) -> Vec<WorkshopItem> {
    let Ok(link_re) = Regex::new(r#"sharedfiles/filedetails/\?id=(\d+)"#) else {
        return Vec::new();
    };
    let Ok(img_re) = Regex::new(r#"<img[^>]*src="([^"]+)"[^>]*>"#) else {
        return Vec::new();
    };
    let Ok(alt_re) = Regex::new(r#"<img[^>]*alt="([^"]+)"[^>]*>"#) else {
        return Vec::new();
    };
    let Ok(author_re) = Regex::new(r">By\s+([^<]+)</a>") else {
        return Vec::new();
    };

    let matches: Vec<_> = link_re.captures_iter(html).collect();
    let mut items = Vec::new();
    let mut seen = std::collections::HashSet::new();

    for (i, cap) in matches.iter().enumerate() {
        let start = cap.get(0).map(|m| m.start()).unwrap_or(0);
        let end = matches
            .get(i + 1)
            .and_then(|n| n.get(0))
            .map(|m| m.start())
            .unwrap_or(html.len());
        let block = &html[start..end.min(html.len())];

        let id = cap.get(1).map(|m| m.as_str().to_string()).unwrap_or_default();
        if id.is_empty() || !seen.insert(id.clone()) {
            continue;
        }

        let title = alt_re
            .captures(block)
            .and_then(|c| c.get(1))
            .map(|m| decode_entities(m.as_str()).trim().to_string())
            .unwrap_or_default();
        let author = author_re
            .captures(block)
            .and_then(|c| c.get(1))
            .map(|m| m.as_str().trim().to_string())
            .unwrap_or_default();
        let preview_url = img_re
            .captures(block)
            .and_then(|c| c.get(1))
            .map(|m| normalize_img(m.as_str()))
            .unwrap_or_default();

        items.push(WorkshopItem {
            id,
            title,
            author,
            preview_url,
            // Sürüm, arama sonrası toplu API çağrısıyla doldurulur (search_workshop)
            version: String::new(),
        });
    }

    items
}

/// Güncel arama sayfasındaki gömülü JSON'dan (React Query state) öğeleri çıkarır.
///
/// HTML'de alan adları kaçışlıdır (`\"publishedfileid\":\"...\"`); önce kaçış
/// çözülür, sonra her `"publishedfileid"` bloğu bir sonraki ID'ye kadar taranır.
/// Başlık `"title"`, görsel `"preview_url"`, sürüm `"tags"` içindeki `"tag":"1.6"`
/// değerlerinden alınır. Yazar JSON'da SteamID (`"creator"`) olduğu için boş bırakılır.
fn parse_search_items_from_json(html: &str) -> Vec<WorkshopItem> {
    let unescaped = html.replace("\\\"", "\"");
    let Ok(id_re) = Regex::new(r#""publishedfileid"\s*:\s*"(\d+)""#) else {
        return Vec::new();
    };
    let Ok(title_re) = Regex::new(r#""title"\s*:\s*"((?:\\.|[^"\\])*)""#) else {
        return Vec::new();
    };
    let Ok(preview_re) = Regex::new(r#""preview_url"\s*:\s*"((?:\\.|[^"\\])*)""#) else {
        return Vec::new();
    };
    let Ok(tag_re) = Regex::new(r#""tag"\s*:\s*"(\d+)\.(\d+)""#) else {
        return Vec::new();
    };
    let Ok(author_re) = Regex::new(r">By\s+([^<]+)</a>") else {
        return Vec::new();
    };

    let matches: Vec<_> = id_re.captures_iter(&unescaped).collect();
    let mut items = Vec::new();
    let mut seen = std::collections::HashSet::new();

    for (i, cap) in matches.iter().enumerate() {
        let id = cap.get(1).map(|m| m.as_str().to_string()).unwrap_or_default();
        if id.is_empty() || !seen.insert(id.clone()) {
            continue;
        }
        let start = cap.get(0).map(|m| m.start()).unwrap_or(0);
        let end = matches
            .get(i + 1)
            .and_then(|n| n.get(0))
            .map(|m| m.start())
            .unwrap_or(unescaped.len());
        let block = &unescaped[start..end.min(unescaped.len())];

        let title = title_re
            .captures(block)
            .and_then(|c| c.get(1))
            .map(|m| decode_entities(&json_unescape(m.as_str())).trim().to_string())
            .unwrap_or_default();
        let preview_url = preview_re
            .captures(block)
            .and_then(|c| c.get(1))
            .map(|m| normalize_img(&json_unescape(m.as_str())))
            .unwrap_or_default();
        let author = author_re
            .captures(block)
            .and_then(|c| c.get(1))
            .map(|m| m.as_str().trim().to_string())
            .unwrap_or_default();

        // RimWorld sürüm etiketleri ("1.6", "1.7") arasından en yükseğini seç.
        let mut best: Option<(u32, u32)> = None;
        for c in tag_re.captures_iter(block) {
            let major: u32 = c.get(1).and_then(|m| m.as_str().parse().ok()).unwrap_or(0);
            let minor: u32 = c.get(2).and_then(|m| m.as_str().parse().ok()).unwrap_or(0);
            if best.map_or(true, |b| (major, minor) > b) {
                best = Some((major, minor));
            }
        }
        let version = best
            .map(|(major, minor)| format!("{major}.{minor}"))
            .unwrap_or_default();

        items.push(WorkshopItem {
            id,
            title,
            author,
            preview_url,
            version,
        });
    }

    items
}

pub async fn get_workshop_details(id: &str) -> Result<WorkshopDetails, String> {
    let client = client()?;

    // 1) GetPublishedFileDetails — anahtarsız POST (temiz JSON)
    let request = client
        .post("https://api.steampowered.com/ISteamRemoteStorage/GetPublishedFileDetails/v1/")
        .form(&[("itemcount", "1"), ("publishedfileids[0]", id)]);
    let resp = send(request, "Detay isteği").await?;

    let json: serde_json::Value = resp
        .json()
        .await
        .map_err(|e| format!("Detay JSON'u okunamadı: {e}"))?;

    let d = &json["response"]["publishedfiledetails"][0];
    if d.is_null() {
        return Err("Mod bulunamadı (Steam detay yanıtı boş).".to_string());
    }

    // 2) Yazar adı — filedetails sayfasından (creator yalnızca sayısal SteamID verir)
    let page = fetch_mod_page(&client, id).await.unwrap_or_default();
    let author = parse_author_name(&page);
    let author = if author.is_empty() {
        d["creator"].as_str().unwrap_or("").to_string()
    } else {
        author
    };

    // 3) Ekran görüntüleri — filedetails sayfasından (best effort)
    let screenshots = parse_screenshots(&page);

    Ok(WorkshopDetails {
        id: d["publishedfileid"].as_str().unwrap_or(id).to_string(),
        title: d["title"].as_str().unwrap_or("").to_string(),
        description: d["description"].as_str().unwrap_or("").to_string(),
        preview_url: d["preview_url"].as_str().unwrap_or("").to_string(),
        screenshots,
        author,
        version: version_from_tags(&d["tags"]),
        file_size: d["file_size"].as_str().and_then(|s| s.parse().ok()).unwrap_or(0),
        time_updated: d["time_updated"].as_u64().unwrap_or(0),
        subscriptions: d["subscriptions"].as_u64().unwrap_or(0),
        favorites: d["favorited"].as_u64().unwrap_or(0),
        score: d["vote_data"]["score"].as_f64().unwrap_or(0.0),
        votes_up: d["vote_data"]["votes_up"].as_u64().unwrap_or(0),
        votes_down: d["vote_data"]["votes_down"].as_u64().unwrap_or(0),
    })
}

/// Başlıkları karşılaştırmak için yalnız harf ve rakamları bırakıp küçük harfe çevirir.
fn normalize_title(value: &str) -> String {
    value
        .chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(|c| c.to_lowercase())
        .collect()
}

/// Arama sorgusu ile sonuç başlığının aynı modu gösterip göstermediğini denetler.
/// Birebir eşleşme veya (en az 4 karakterlik) önek eşleşmesi kabul edilir;
/// böylece "Mod" / "Mod (Continued)" gibi sürüm ekleri tolere edilir.
fn titles_match(query: &str, title: &str) -> bool {
    let q = normalize_title(query);
    let t = normalize_title(title);
    if q.is_empty() || t.is_empty() {
        return false;
    }
    if q == t {
        return true;
    }
    if q.len() >= 4 && t.starts_with(&q) {
        return true;
    }
    if t.len() >= 4 && q.starts_with(&t) {
        return true;
    }
    false
}

/// Kurulu bir modun package_id / adı → nümerik workshop ID'sini bulur.
/// (SteamCMD yalnızca nümerik workshop ID ile indirme yapar.)
/// İlk arama sonucu körlemesine seçilmez; başlık normalize edilerek doğrulanır.
pub async fn resolve_workshop_id(package_id: &str, name: &str) -> Result<String, String> {
    let mut searched: Vec<String> = Vec::new();
    for query in [package_id, name] {
        let query = query.trim();
        if query.is_empty() {
            continue;
        }
        searched.push(query.to_string());
        let items = search_workshop(query, 1, "readytouseitems", "textsearch").await?;
        if let Some(matched) = items.iter().find(|item| titles_match(query, &item.title)) {
            return Ok(matched.id.clone());
        }
    }
    Err(format!(
        "'{}' için atölyede başlık eşleşmesi bulunamadı (denenen sorgular: {}).",
        package_id,
        searched.join(", ")
    ))
}

/// Google Translate'in tarayıcı arayüzünün kullandığı anahtarsız ucu ile çevirir.
/// Dili otomatik algılar (`sl=auto`).
///
/// Google tek istek başına yaklaşık 5000 karakter kabul eder; bu yüzden uzun
/// metinler en yüksek parça boyutundan (4800) parçalara bölünerek çevrilir.
/// Kısmi başarı `Ok` sayılmaz: herhangi bir parça çevrilemezse tüm işlem hata döner.
pub async fn translate_text(text: &str, target: &str) -> Result<String, String> {
    let client = client()?;
    let target = if target.trim().is_empty() { "tr" } else { target.trim() };

    const MAX_CHUNK: usize = 4800;
    let chunks = split_chunks(text, MAX_CHUNK);

    let mut parts: Vec<String> = Vec::with_capacity(chunks.len());
    let mut failures: Vec<String> = Vec::new();
    for (index, chunk) in chunks.iter().enumerate() {
        match translate_chunk(&client, chunk, target).await {
            Ok(translated) => parts.push(translated),
            Err(err) => {
                // Hangi parçanın çevrilemediğini rapora yaz; metnin kendisini hata
                // mesajına gömmemek için yalnız uzunluk ve baş kısmı verilir.
                let preview: String = chunk.chars().take(40).collect();
                failures.push(format!(
                    "parça {} ({} karakter, '{}…'): {}",
                    index + 1,
                    chunk.chars().count(),
                    preview,
                    err
                ));
            }
        }
    }

    if !failures.is_empty() {
        return Err(format!(
            "Çeviri kısmen başarısız: {} / {} parça çevrilemedi; kısmi çeviri döndürülmedi. Hatalar: {}",
            failures.len(),
            chunks.len(),
            failures.join(" | ")
        ));
    }

    let out = parts.join("\n\n").trim().to_string();
    if out.is_empty() {
        return Err("Çeviri boş döndü (Google Translate erişilemez olabilir).".to_string());
    }
    Ok(out)
}

/// Tek bir parçayı çevirir. POST kullanılır (GET'teki URL uzunluk sınırı sorun olmaz).
async fn translate_chunk(client: &reqwest::Client, chunk: &str, target: &str) -> Result<String, String> {
    let request = client
        .post("https://translate.googleapis.com/translate_a/single")
        .form(&[
            ("client", "gtx"),
            ("sl", "auto"),
            ("tl", target),
            ("dt", "t"),
            ("q", chunk),
        ]);
        let resp = send(request, "Çeviri isteği").await?;

    let json: serde_json::Value = resp
        .json()
        .await
        .map_err(|e| format!("Çeviri yanıtı okunamadı: {e}"))?;

    let mut out = String::new();
    if let Some(arr) = json[0].as_array() {
        for seg in arr {
            if let Some(s) = seg[0].as_str() {
                out.push_str(s);
            }
        }
    }

    let out = out.trim().to_string();
    if out.is_empty() {
        return Err("Çeviri boş döndü (Google Translate erişilemez olabilir).".to_string());
    }
    Ok(out)
}

/// Metni `max` karaktere kadar parçalara böler; mümkünse satır sonlarından böler.
/// UTF-8 güvenlidir (çok baytlı karakterleri ortadan bölmez).
fn split_chunks(text: &str, max: usize) -> Vec<String> {
    let mut chunks = Vec::new();
    let bytes = text.len();
    let mut start = 0usize;
    while start < bytes {
        let mut end = (start + max).min(bytes);
        // char sınırına hizala (Türkçe karakterler 2 bayt olabilir)
        while end < bytes && !text.is_char_boundary(end) {
            end -= 1;
        }
        if end < bytes && end - start > 1 {
            // Satır sonuna göre bölmeyi dene (paragraf/kelime ortası kesilmesin)
            if let Some(rel) = text[start..end].rfind('\n') {
                if rel > 0 {
                    end = start + rel + 1;
                }
            }
        }
        chunks.push(text[start..end].to_string());
        start = end;
    }
    chunks
}

/// Mod sayfasını bir kez indirir; yazar adı ve ekran görüntüleri aynı sayfadan okunur.
async fn fetch_mod_page(client: &reqwest::Client, id: &str) -> Option<String> {
    let url = format!("https://steamcommunity.com/sharedfiles/filedetails/?id={id}");
    let page = match send(client.get(&url), "Mod sayfası").await {
        Ok(resp) => resp.text().await.map_err(|e| crate::net::explain(&e)),
        Err(e) => Err(e),
    };
    page.map_err(|err| eprintln!("[workshop] Mod sayfası alınamadı ({id}): {err}")).ok()
}

fn parse_author_name(html: &str) -> String {
    if let Ok(re) = Regex::new(r#"(?s)friendBlockContent">\s*([^<]+)"#) {
        if let Some(cap) = re.captures(html) {
            if let Some(m) = cap.get(1) {
                let name = m.as_str().trim().to_string();
                if !name.is_empty() {
                    return name;
                }
            }
        }
    }
    String::new()
}

fn parse_screenshots(html: &str) -> Vec<String> {
    let doc = scraper::Html::parse_document(html);
    let selectors = [
        "#highlight_strip img",
        ".highlight_strip_screenshot img",
        "a.highlight_screenshot_link img",
    ];

    let mut shots = Vec::new();
    for sel in selectors {
        if let Ok(sel) = scraper::Selector::parse(sel) {
            for img in doc.select(&sel) {
                if let Some(src) = img.value().attr("src") {
                    let cleaned = normalize_img(src);
                    if cleaned.starts_with("https://") && !shots.contains(&cleaned) {
                        shots.push(cleaned);
                    }
                }
            }
        }
        if !shots.is_empty() {
            break;
        }
    }

    shots
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Ağsız örnek: kart HTML'i yok, yalnız gömülü (kaçışlı) JSON var.
    const EMBEDDED_JSON_HTML: &str = r#"<html><script>self.__next_f.push([1,"{\"data\":{\"current_page\":1,\"results\":[{\"publishedfileid\":\"111\",\"creator\":\"76561190000000001\",\"preview_url\":\"https://images.steamusercontent.com/a/?imw=288&imh=162\",\"title\":\"Cute Chicks and Hatchlings\",\"tags\":[{\"tag\":\"Mod\"},{\"tag\":\"1.5\"},{\"tag\":\"1.6\"}]},{\"publishedfileid\":\"222\",\"creator\":\"76561190000000002\",\"preview_url\":\"https://images.steamusercontent.com/b/\",\"title\":\"Magic Retextured\",\"tags\":[{\"tag\":\"1.4\"}]}]}}"])</script></html>"#;

    #[test]
    fn parses_items_from_embedded_json() {
        let items = parse_search_items(EMBEDDED_JSON_HTML);
        assert_eq!(items.len(), 2, "iki öğe bekleniyordu");
        assert_eq!(items[0].id, "111");
        assert_eq!(items[0].title, "Cute Chicks and Hatchlings");
        assert_eq!(items[0].version, "1.6");
        assert!(items[0].preview_url.contains("imw=636&imh=358"));
        assert_eq!(items[1].id, "222");
        assert_eq!(items[1].title, "Magic Retextured");
        assert_eq!(items[1].version, "1.4");
    }

    /// Eski kart HTML'i varsa onun başlıkları korunmalı, sürüm JSON'dan gelmeli.
    #[test]
    fn decodes_every_entity_once() {
        assert_eq!(decode_entities("Wilhelm&#x27;s &amp;lt; A&#39;B &quot;x&quot; & y &bilinmez; ç&"), "Wilhelm's &lt; A'B \"x\" & y &bilinmez; ç&");
    }

    #[tokio::test]
    #[ignore = "ağ gerekir"]
    async fn live_scenarios() {
        let items = search_workshop("", 1, "scenarios", "trend").await.unwrap();
        let ids: Vec<String> = items.iter().take(20).map(|i| i.id.clone()).collect();
        let details = fetch_details(&client().unwrap(), &ids).await.unwrap();
        assert!(!details.is_empty() && details.iter().all(|d| d["tags"].to_string().contains("Scenario")), "{items:?}");
    }

    #[test]
    fn keeps_html_titles_and_fills_version_from_json() {
        let html = r#"<a href="https://steamcommunity.com/sharedfiles/filedetails/?id=111"><img src="https://x/a.jpg" alt="Kart Başlığı"></a><span>By Fish</span><script>self.__next_f.push([1,"{\"results\":[{\"publishedfileid\":\"111\",\"title\":\"Kart Başlığı\",\"tags\":[{\"tag\":\"1.6\"}]}]}"])</script>"#;
        let items = parse_search_items(html);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].title, "Kart Başlığı");
        assert_eq!(items[0].version, "1.6");
    }
}
