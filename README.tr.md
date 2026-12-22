# RimUI

> RimWorld için hızlı, koyu ve endüstriyel bir masaüstü mod yöneticisi — **Tauri 2 + TypeScript + Rust**.

RimUI 1300'den fazla modu iki rafta yönetir, yükleme sırasını bağımlılıklara göre korur; profil, Steam Atölye tarayıcısı ve altı dili tek bir yerel pencerede birleştirir. Büyük listeler için tasarlandı: tarama, sıralama ve çizim akıcı kalır.

**Dil:** [English](README.md) · [Türkçe](README.tr.md) · [Deutsch](README.de.md) · [Français](README.fr.md) · [Español](README.es.md) · [Русский](README.ru.md)

## İndirme

[Son sürümden](https://github.com/Pulsariums/RimUi/releases/latest) Windows x64 portable ZIP'i indir, aç ve `RimUI.exe` dosyasını çalıştır. Kurulum yok. Microsoft Edge WebView2 Runtime gerekir (Windows 10/11'de genellikle kurulu gelir).

Linux x64: `.AppImage` dosyasını indir, çalıştırma izni ver (`chmod +x`) ve aç; ya da `.deb` paketini kur. SteamCMD 32-bit kütüphane ister (Debian/Ubuntu: `lib32gcc-s1`).

## Güncellemeler

RimUI yeni sürümü açılışta ve Ayarlar → Hakkında bölümünde denetler. **Kur ve yeniden başlat** yeni sürümü indirir, SHA-256 ile doğrular ve uygulamayı yeniden açar (Windows ve AppImage; `.deb` indirme sayfasını açar). 1.0.9 ve öncesi bir kez elle değiştirilmelidir.

## Ekran Görüntüleri

![Ana ekran — komut merkezi, iki raf, mod detayı](docs/screenshots/main-en.png)

| Ayarlar | Steam Atölye |
|---|---|
| ![Ayarlar — dil, yollar, indirme yöntemi](docs/screenshots/settings-en.png) | ![Steam Atölye — tarayıcı, detay, indirme kuyruğu](docs/screenshots/steamcmd-en.png) |

## Özellikler

- **İki raf** — Kütüphane (pasif) ↔ aktif yükleme sırası; bırakma aralığını gösteren turuncu çizgiyle sürükle-bırak.
- **Arama ve filtreler** — tam metin arama, kaynak filtresi (Tümü / Atölye / Yerel / Harici / DLC / Ölü), RimWorld sürüm filtresi; yükleme sırası, ad, yazar, son değişiklik veya bağımlılık sayısına göre sıralama.
- **Profiller (presetler)** — oluştur, kaydet, uygula, çoğalt, yeniden adlandır, sil; çalışma kopyası Default'tan ayrı tutulur; `.rimui` (groups + mod files), `.rml`, `ModsConfig.xml`, `.txt` içe/dışa aktarma.
- **Kurallara göre sıralama** — modların kuralları (`About.xml`), RimSort topluluk kuralları ve bağımlılıklar tek grafta çözülür; doğru liste değişmez, çelişen kural atlanır.
- **Kaydet ve Başlat** — Default oyunun kendi listesidir, yalnız kaydedince değişir; preset'ler her değişikliği kendisi kaydeder. Preset'i istediğin gibi dizersin; oyunun yükleme sırası ayrıca hesaplanır. Başlat kaydeder ve oyunu açar.
- **Hata kayıtları** — RimWorld günlüklerini okur, sorumlu modları gösterir ve sorunu açıklar.
- **Beş tema** — mavi, grafit, orman, kâğıt ve buz.
- **Sıralamayı doğrula** — başarı toast'ı; eksik bağımlılık penceresi kütüphanedekileri aktifleştirir, kalanları Atölye'den indirir (DLC etiketi dahil); döngü hataları; sıra ihlallerinde SORT önerisi.
- **Geri Al / İleri Al** — kalıcı geçmiş, varsayılan 30 adım.
- **Steam Atölye** — arama (boş aramada trend), filtreler, önbelleklenmiş detaylar, tekerlek zoom ve sürüklemeli galeri lightbox'ı, toplu kuyruk, 1–100 eşzamanlı indirme (varsayılan 3), güncelleme sekmesi.
- **Kütüphane** — diskteki bütün modlar tek pencerede: klasör veya ZIP bırakarak ekleme, seçili modları ya da bütün preseti ZIP yapma, gruplama, favori, çöp kutusuna silme ve güncellemesi olan Atölye modlarını görme.
- **İndirme yöntemleri** — SteamCMD (gömülü bootstrap, anonim) veya Steam istemcisi (Steam açık + RimWorld lisansı gerekir); lisans yoksa net hata.
- **Yol tespiti** — Steam registry + `libraryfolders.vdf`, Epic manifest, GOG registry, Heroic, Linux standart yolları, sınırlı program taraması; seçici yanlış "Belgeler" klasörünü açmaz.
- **Performans** — Rust'ta single-flight tarama + 10 sn önbellek + SQLite metadata önbelleği; arayüzde diff render; aynı anda çift tarama engellenir.
- **Altı dil** — seçilen dil tüm pencerelere anında yayılır; `document.lang` doğru büyük/küçük harfi sağlar.
- **Ayrı pencereler** — Ayarlar ve SteamCMD kendi penceresinde açılır; tekrar açma isteği mevcut pencereyi öne getirir.

## Kurulum (geliştirici)

```bash
npm install
npm run tauri dev
npm run build
npm run tauri build
```

Gereksinimler: Node.js 18+, Rust stable, Tauri v2 ön koşulları (Windows: WebView2 + MSVC) ve Atölye için internet erişimi.

## Kullanım

1. İlk açılışta yolları otomatik tespit et veya elle seç.
2. Kütüphaneden aktif rafa sürükle ya da çift tıkla.
3. Bağımlılıklara göre sıralamak için SORT; listeyi denetlemek için VALIDATE.
4. Yükleme sırasını oyun dosyalarına yazmak için SAVE; aktif çalışma alanını `ModsConfig.xml` ve Default'a yazıp oyunu başlatmak için LAUNCH.
5. Profil oluştur, kaydet, gerektiğinde dışa aktar.
6. Kütüphane → Atölye → kuyruğa ekle → indir.

LAUNCH sıralama yapmaz. Sıralama her zaman ayrı bir SORT işlemidir.

## Mimari

```
src/                 TypeScript arayüz
  components/        mod-list, shared
  store/             modStore, profileStore, settingsStore
  services/          modService, i18nService, windowManager
  windows/           steamcmd, settings
src-tauri/src/       Rust
  mod_engine/        xml_parser, sorter, dependency, orchestrator, safe_path
  data_store/        cache (SQLite), profile (JSON)
  path_detect.rs     Steam/Epic/GOG/Heroic/Linux yol tespiti
  steamcmd.rs        SteamCMD indirme/güncelleme
  steamworks_dl.rs   Steam istemcisi indirme
  workshop.rs        Atölye arama/detay/çeviri
tools/               yardımcı Rust araçları
```

## SteamCMD ve Atölye notları

- Bootstrap ikiliye gömülüdür; ilk indirmede kendiliğinden kurulur (sıkıştırılmış yaklaşık 775 KB, ilk açılışta yaklaşık 158 MB). Ayarlar'dan mevcut bir `steamcmd.exe` seçilebilir.
- İndirmeler `+login anonymous +workshop_download_item 294100 <id>` ile çalışır.
- Modlar doğrudan RimWorld `Mods` klasörüne iner.
- Steam istemcisi yöntemi yalnız Steam açıkken ve hesapta RimWorld lisansı varken çalışır.
- Arama ve detay API anahtarı istemez: Steam topluluk sayfası scrape edilir, gömülü JSON dizini okunur.

## Lisans

MIT
