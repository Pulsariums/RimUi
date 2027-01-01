<p align="center">
  <img src="public/rimui-mark.svg" width="96" alt="RimUI logosu" />
</p>

# RimUI

> RimWorld için hızlı, koyu ve endüstriyel bir masaüstü mod yöneticisi — **Tauri 2 + TypeScript + Rust**.

RimUI büyük mod listelerini iki rafta yönetir, yükleme sırasını bağımlılıklara göre korur; profilleri, mod kütüphanesini, hata kayıtlarını, Steam Atölye tarayıcısını ve altı dili tek bir yerel masaüstü penceresinde birleştirir. 1300+ modluk kurulumlar için tasarlandı: tarama, sıralama ve çizim akıcı kalır.

**Dil:** [English](README.md) · [Türkçe](README.tr.md) · [Deutsch](README.de.md) · [Français](README.fr.md) · [Español](README.es.md) · [Русский](README.ru.md)

## İndirme

En güncel sürümü **[Releases](https://github.com/Pulsariums/RimUi/releases/latest)** sayfasından indir.

- **Windows x64:** taşınabilir ZIP'i açıp `RimUI.exe` dosyasını çalıştır veya kurulum dosyasını kullan. Taşınabilir sürümde kurulum gerekmez.
- **Linux x64:** `.AppImage` dosyasını indir, çalıştırılabilir yap (`chmod +x`) ve çalıştır ya da `.deb` paketini kur. SteamCMD için 32-bit kütüphaneler gerekir (Debian/Ubuntu'da `lib32gcc-s1`).
- **Gereksinim:** Microsoft Edge WebView2 Runtime (Windows 10/11'de genellikle kuruludur) ve Atölye özellikleri için internet erişimi.
- Sürüm notları ve SHA-256 değeri release sayfasında yayınlanır.
- Derlemeler imzasızdır; Windows SmartScreen ilk açılışta uyarı gösterebilir.
- RimUI tek örnektir: ikinci kez açıldığında mevcut pencere geri getirilir ve öne alınır. Ayarlar ve SteamCMD ayrı pencerelerdir; tekrar açma isteği yeni pencere üretmek yerine mevcut pencereyi öne getirir.

## Güncellemeler

RimUI açılışta ve **Ayarlar → Hakkında** bölümünde yeni sürüm olup olmadığını denetler. **Kur ve yeniden başlat** yeni sürümü indirir, SHA-256 değerini doğrular ve uygulamayı yeniden başlatır (Windows ve AppImage; `.deb` indirme sayfasını açar). 1.0.9 ve daha eski sürümler bir kez elle değiştirilmelidir.

## Ekran Görüntüleri

![Ana ekran — komut merkezi, iki raf, mod detayı](docs/screenshots/main-en-v2.png)

| Ayarlar | Steam Atölye |
|---|---|
| ![Ayarlar — dil, tema, yazı tipi](docs/screenshots/settings-en-v2.png) | ![Steam Atölye — tarayıcı, detay, indirme kuyruğu](docs/screenshots/steamcmd-en-v2.png) |

## Özellikler

### Mod çalışma alanı

- **İki raf** — Kütüphane (pasif) ve aktif yükleme sırası yan yana durur; raflar arasında veya aktif raf içinde turuncu bırakma çizgisiyle sürükle-bırak yapılır.
- **Arama, filtre ve sıralama** — tam metin arama, kaynak filtresi (Tümü / Atölye / Yerel / Harici / DLC / Ölü / Senaryolar), RimWorld sürüm filtresi; yükleme sırası, ad, yazar, son değişiklik, bağımlılık sayısı veya hata durumuna göre sıralama.
- **DLC işleyişi** — resmî ek paketler her iki rafta kendi üst grubunda kalır; farklı görsel, gerçek ad ve `DLC` etiketi taşır. Aç/kapa durumu raflara göre ayrı tutulur.
- **Özel gruplar** — grup oluştur, yeniden adlandır ve sil; kart menüsünden gruba mod ekle veya çıkar. Gruplar profille birlikte saklanır.
- **Mod detayı** — sağ panelde önizleme, meta veri, bağımlılıklar, ters bağımlılıklar, açıklama ve son oturumdaki hatalar.
- **Ters bağımlılık sayısı** — kart kaç aktif modun ona bağımlı olduğunu gösterir; detay paneli bu modları listeler. Sayım yalnız aktif liste içinde yapılır.
- **Silinen mod hayaleti** — aktif bir mod diskten kaybolursa kartı aktif rafta `SILINMIS`/ölü olarak kalır. Paket kimliği, görünen ad ve atölye kimliği saklanır; karttan yeniden indirilebilir.
- **Canlı tazeleme** — Mods klasörü pencere öne gelince, görünürken 60 saniyede bir ve raf tazeleme düğmesiyle yeniden taranır.
- **Senaryo desteği** — senaryo dosyaları tanınır, ayrı gruplanır ve kullanılmadan önce eksik içerik açısından denetlenir; mod listesinin yanına `.rsc` olarak dışa aktarılabilir.

### Yükleme sırası, kaydetme ve başlatma

- **Bağımlılık ve kural motoru** — RimWorld `About.xml` biçimlerini (`<dependencies>`, `<modDependencies>`, `<modDependenciesByVersion>`), `loadBefore` / `loadAfter` alanlarını ve RimSort topluluk kurallarını tek grafikte birleştirir. Doğru sıradaki liste değiştirilmez; çelişen kurallar atlanır.
- **Deterministik sıralama** — RimSort tarzı katmanlama + topolojik (Kahn) sıralama; aktif sıra eşitlik bozucu olarak kullanılır, döngü tespiti yapılır.
- **Sıralamayı doğrula** — eksik bağımlılık, döngü ve sıra ihlallerini denetler. Kurulu ama pasif bağımlılıklar önerilir/aktifleştirilir; eksik bağımlılıklar Steam kimliğiyle Atölye'den indirilebilir (DLC etiketi dahil).
- **Kaydet ve Başlat** — **Default** oyunun kendi listesidir ve yalnız sen kaydedince değişir; **presetler** her değişikliği kendiliğinden kaydeder ve görünen sıra hesaplanan oyun sırasından ayrıdır. **Başlat** çalışma alanını `ModsConfig.xml` ve Default'a yazar, ardından RimWorld'ü başlatır. Oyun açıkken başlat düğmesi **Oyunu kapat** olur ve onaydan sonra oyunu kapatır.
- **Başlatma ön kontrolü** — başlatmadan önce eksik bağımlılıklar denetlenir; oyun sürümü mod hedefleriyle karşılaştırılır ve daha yeni oyun için yapılmış modlar işaretlenir. Başlatma sıralama yapmaz; sıralama ayrı SIRALA işlemidir.
- **ModsConfig izleyici** — `ModsConfig.xml` üzerindeki dış değişiklikler gecikmeli olarak arayüze yansıtılır. RimWorld mod yükleme hatası sonrası dosyayı yalnız Core'a sıfırlarsa RimUI aktif listeyi korur ve uyarı gösterir.
- **Güvenli kapatma** — kaydedilmemiş Default çalışması varken kapatırken **Kaydet ve çık / Kaydetmeden çık / Vazgeç** sorulur; kaydetme ve kapatma hataları sessiz kalmaz, bildirilir.

### Profiller, geçmiş ve kütüphane

- **Profiller (presetler)** — profil oluştur, kaydet, uygula, çoğalt, yeniden adlandır ve sil; çalışma kopyası Default'tan ayrı tutulur.
- **İçe / dışa aktarma** — `.rimui` (gruplar + mod dosyaları), okunabilir `.rml` listeleri, `ModsConfig.xml` ve düz `.txt`; içe aktarımda yinelenen kimlikler ve bilinmeyen girdiler çözülür.
- **Geri Al / İleri Al** — profil başına kalıcı geçmiş, varsayılan 30 adım; araç çubuğu veya `Ctrl+Z`, `Ctrl+Y`, `Ctrl+Shift+Z`.
- **Kütüphane sekmesi** — diskteki tüm modlar tek görünümde: klasör veya ZIP bırakarak ekle, seçili modları ya da tüm preset'i ZIP olarak paketle, grupla/favori ekle, çöp kutusuna sil; kopya / bozuk / güncellenebilir / Atölye'den kalkmış modları filtrele ve Atölye güncellemelerini gör.
- **Senaryolar ve mod paketleri** — senaryo sekmesi, eksik içerik uyarıları ve seçili mod/preset paketleme.

### Hata kayıtları ve kayıt doktoru

- **Kayıt raporları** — RimWorld'ün güncel, önceki ve çökme kayıtlarını (`Player.log`, `Player-prev.log`, çökme klasörleri) okur, eski oturumları ZIP olarak saklar ve **Ayarlar → Hatalar** altında listeler.
- **Sorumlu modlar** — hatalar onlara neden olan modlarla eşleştirilir, önem derecesine göre gruplanır ve her hata kartında tek ve net bir düzeltme önerilir; ilgili hatalar ve şüpheli modlar listede işaretlenir.
- **Eylemler** — hatayı kopyala, önceden doldurulmuş GitHub bildirimi aç, mod kartına git, şüpheli modu pasifleştir/sil veya terk edilmiş modun yerine alternatif ara.
- **Bellek ve sürüm açıklamaları** — bellek yetersizliği çökmeleri ve RimWorld 1.7 dönemi hataları anlaşılır dille açıklanır; daha yeni oyun için yapılmış modlar başlatmadan önce uyarılır.

### Steam Atölye ve indirmeler

- **Atölye tarayıcısı** — arama, bölüm ve sıralama filtreleri, sayfalı sonuçlar; boş aramada varsayılan tarama listesi gelir. Detaylar pencere içinde 10 dakika önbelleklenir.
- **Mod detay paneli** — yazar, puan, abone sayısı, dosya boyutu, son güncelleme, açıklama, zoom/sürüklemeli ekran görüntüsü galerisi, çeviri düğmesi ve **Atölye'de Aç**.
- **Başlama izinli kuyruk** —
  - `KUYRUĞA EKLE` modu **İzin bekliyor** (`İZİN BEKLİYOR`) durumunda ekler; henüz indirmez.
  - `HEMEN İNDİR` modu ekleyip hemen başlatır.
  - Kuyruk sekmesinde bekleyen her satırın kendi **BAŞLAT** düğmesi vardır; `BEKLEYENLERİ BAŞLAT` tüm bekleyenleri başlatır. İndirme sürerken eklenen satırlar kuyruğa girer.
  - Varsayılan eşzamanlılık **1**'dir (sıralı). Ayarlardaki 1–100 eşzamanlı indirme seçeneği korunur.
- **Gizli SteamCMD ve ilerleme** — SteamCMD gizli konsolla çalışır; çıktısı yakalanır ve staging boyutu izlenerek yüzde ve hız hesaplanır. İlerleme satırda ve alttaki genel çubukta görünür. Bağlantı aşamasında `BAĞLANIYOR` yazar; yüzde staging başlayınca görünür. Çalışan indirmeler iptal edilebilir.
- **Güncellemeler sekmesi** — kurulu modlar Atölye verileriyle güncel/hedef RimWorld sürümleri ve daha yeni oyun uyarıları için karşılaştırılır; güncellemeler doğrudan canlı kuyruğa girer.
- **Kurulu/Kütüphane sekmesi** — kurulu modları listeler, atölye kimliklerini çözer, indirme durumunu ve güncellenebilir / kopya / bozuk / kaldırılmış rozetlerini gösterir.
- **İndirme yöntemleri** — SteamCMD (gömülü bootstrap, anonim; ilk kullanımda yönetilen klasör) veya Steam istemcisi (Steam açık ve hesapta RimWorld lisansı olmalıdır). Lisans yoksa net hata gösterilir.
- **Görsel ve detay düzeltmeleri** — Atölye görselleri Steam CDN alan adlarından (`steamusercontent.com`, `steamstatic.com`, `akamaihd.net`, `steamcommunity.com`) yüklenir; yüklenemeyen görsel `NO IMG` olur; boyut KB/MB/GB, oy yoksa puan `—` görünür.

### Ayarlar ve arayüz

- **Altı dil** — English, Türkçe, Deutsch, Français, Español, Русский; dil değişince açık tüm pencereler anında güncellenir.
- **Beş tema** — Mavi, Grafit, Orman, Kâğıt ve Buz.
- **Altı yazı tipi** — Inter, Segoe UI, Consolas, Candara, Permanent Marker ve Comic Sans MS.
- **Yollar** — Steam registry + `libraryfolders.vdf`, Epic manifestleri, GOG registry, Heroic, standart Linux yolları ve sınırlı program taraması; elle seçim her zaman mümkündür.
- **Diğer ayarlar** — indirme yöntemi, eşzamanlı indirme sayısı, geçmiş sınırı, önbellek temizleme, güncelleme denetimi ve Hakkında paneli.
- **Ayrı pencereler** — Ayarlar ve SteamCMD kendi Tauri pencerelerinde açılır.

### Güvenlik ve performans

- **Yol koruması** — mod yolları başlatma/yazma/silme öncesi doğrulanır; yalnız ayarlı Mods klasörüne, `ModsConfig.xml` dosyasına ve RimUI'nin kendi veri klasörlerine dokunulur.
- **Oyun çekirdeğine yazma yok** — RimUI oyunun `Data/Core` klasörünü değiştirmez, oyun derlemelerini çalışma zamanında yamalamaz ve dokuları yeniden yazmaz.
- **Hızlı tarama** — Rust'ta tek uçuşlu tarama, 10 saniyelik tarama önbelleği, SQLite meta veri önbelleği, fark tabanlı arayüz çizimi, sınırlı kuyruk güncellemeleri ve gecikmeli `ModsConfig.xml` izleyici.
- **Telemetri yok** — RimUI analitik veri göndermez; ağ erişimi Steam Atölye sayfaları, SteamCMD, güncelleme denetimi ve isteğe bağlı çeviri için kullanılır.

## Kullanım

1. **İlk açılış** — RimUI'nin RimWorld yollarını otomatik bulmasına izin ver veya Ayarlar'dan elle seç.
2. **Yükleme sırasını kur** — modları kütüphane rafından aktif rafa sürükle ya da kart menüsünden aktifleştir. DLC'ler kendi üst gruplarında kalır.
3. **Sırala ve doğrula** — bağımlılık ve kurallara göre sıralamak için SIRALA; eksik bağımlılık, döngü ve sıra ihlalleri için DOĞRULA.
4. **Kaydet veya başlat** — Default altında KAYDET aktif listeyi `ModsConfig.xml` dosyasına yazar; BAŞLAT ön kontrolü yapıp çalışma alanını yazar ve RimWorld'ü başlatır. Presetler kendi değişikliklerini otomatik kaydeder.
5. **Profiller ve gruplar** — profil oluştur, kaydet, grupları düzenle; gerektiğinde `.rimui`, `.rml`, `ModsConfig.xml` veya `.txt` olarak dışa aktar.
6. **Silinen modları onar** — silinmiş aktif mod hayalet kart olarak kalır; indirme düğmesini veya eksik bağımlılık penceresini kullan.
7. **Steam Atölye** — `[STEAMCMD]` penceresini aç, ara veya göz at; `KUYRUĞA EKLE` (BAŞLAT bekler) ya da `HEMEN İNDİR` (hemen başlar). İlerlemeyi Kuyruk sekmesinden izle.
8. **Hata kayıtları** — başarısız açılıştan sonra **Ayarlar → Hatalar** bölümünden oturum kaydını seç, sorumlu modu ve düzeltme önerisini oku.

## SteamCMD ve Atölye notları

- SteamCMD bootstrap ikiliye gömülüdür ve ilk kullanımda `%LOCALAPPDATA%\RimWorldForge\steamcmd` klasörüne çıkarılır. İlk açılışta SteamCMD kendini günceller (yaklaşık 150 MB).
- Ayarlar'dan ayrı bir `steamcmd.exe` seçilebilir; RimUI yönetilen kopyayı kurmadan önce mevcut kurulumu arar.
- İndirmeler benzersiz geçici bir çalışma klasöründe `+login anonymous +workshop_download_item 294100 <id> +quit` komutuyla yapılır; ardından içerik ayarlı Mods klasörüne taşınır. İptal edilen indirmede SteamCMD süreç ağacı sonlandırılır.
- SteamCMD atölye indirmelerinde kullanılabilir yüzde basmaz; RimUI ilerlemeyi staging klasöründen ve `content_log.txt` içindeki `stage` toplamından tahmin eder. Yüzde yaklaşıktır; eşzamanlılık 1'den büyükse aktif satırların ortalamasıdır.
- Arama ve detaylar API anahtarı istemez: topluluk sayfaları scrape edilir, gömülü JSON dizini okunur. Arama, galeri görselleri ve indirmeler için Steam'e ağ erişimi gerekir.
- SteamCMD konsol pencereleri `CREATE_NO_WINDOW` ile gizlenir; yol tespiti ve Steam denetimi için kullanılan `reg` ve `tasklist` çağrıları da gizlidir.

## Veriler ve dosyalar

| Öğe | Konum |
|---|---|
| RimWorld modları | Ayarlı Mods klasörü (otomatik bulunur veya Ayarlar'dan seçilir) |
| Oyun yapılandırması | `%USERPROFILE%\AppData\LocalLow\Ludeon Studios\RimWorld by Ludeon Studios\Config\ModsConfig.xml` |
| Profiller | `%LOCALAPPDATA%\RimWorldModHelper\profiles.json` (localStorage önbellek olarak kullanılır) |
| Meta veri önbelleği | `%LOCALAPPDATA%\RimWorldModHelper\mods_cache.db` |
| Yönetilen SteamCMD | `%LOCALAPPDATA%\RimWorldForge\steamcmd` |
| Arşivlenen kayıtlar | `%LOCALAPPDATA%\RimWorldForge\logs` |
| Ayarlar ve arayüz durumu | WebView localStorage (`app_settings`, dil, yazı tipi, tema, arayüz tercihleri) |

RimUI, RimWorld yapılandırmasına ve Mods klasörüne yalnız sen kaydettiğinde, uyguladığında, indirdiğinde veya başlattığında yazar. Profiller ve önbellek dosyaları RimUI'nin kendi yerel veri klasörlerinde kalır.

## Geliştirme

Gereksinimler: Node.js 18+, Rust stable (`rust-toolchain.toml` ile sabitlenir), Tauri v2 ön koşulları (Windows: MSVC derleme araçları + WebView2; Linux: WebKitGTK, librsvg, patchelf, xdg-utils) ve Atölye özellikleri için internet erişimi.

```bash
npm install
npm run tauri dev       # geliştirme modunda çalıştır
npm run build           # TypeScript denetimi + Vite üretim derlemesi
npm run tauri build     # yerel derleme
```

Release derlemeleri GitHub Actions ile üretilir (**Actions → Release → Run workflow**). İş akışı Windows ve Linux paketlerini derler, release oluşturur ve taşınabilir Windows ZIP'ini (`RimUI-<sürüm>-windows-x64-portable.zip`) ve Linux `.AppImage` / `.deb` dosyalarını yükler.

### Proje yapısı

```
src/                         TypeScript arayüz
  main.ts                    uygulama denetleyicisi, kapatma akışı, profiller, başlatma
  components/mod-list/       raflar, kartlar, sürükle-bırak, detay paneli
  components/shared/         Toast, ErrorModal, ConfirmModal ve ortak bileşenler
  store/                     modStore, profileStore, settingsStore
  services/                  modService, modListIO, i18nService, windowManager,
                             tauriBridge, modRefStore, libraryService, updater,
                             scenarioService, replacements, gameErrors
  ui/                        görünüm, temalar, seçim, dışa aktarma/güncelleme pencereleri
  windows/steamcmd/          Atölye tarayıcısı, kütüphane, kuyruk ve ilerleme
  windows/settings/          ayar panelleri ve hata kayıtları
  i18n/                      tr, en, de, fr, es, ru sözlükleri
  styles/                    tasarım belirteçleri ve bileşen stilleri
src-tauri/src/               Rust arka uç
  lib.rs                     Tauri komutları, eklentiler ve tek örnek geri çağrısı
  mod_engine/                xml_parser, sorter, community_rules, replacements, safe_path
  data_store/                cache (SQLite)
  path_detect.rs             Steam/Epic/GOG/Heroic/Linux yol tespiti
  child_env.rs               gizli konsol süreç yardımcısı ve süreç ağacı sonlandırma
  steamcmd.rs                SteamCMD bootstrap, indirme, ilerleme izleyici
  steamworks_dl.rs           Steam istemcisi indirmesi
  workshop.rs                Atölye arama/detay/sürüm/çeviri
  game.rs, library.rs        oyun başlatma/durumu ve kütüphane işlemleri
  log_doctor/                RimWorld kayıt ayrıştırma, raporlama ve arşiv
  scenarios.rs               senaryo tanıma ve doğrulama
  self_update.rs             uygulama içi güncelleme denetimi ve kurulum
  resources/steamcmd.zip     gömülü SteamCMD bootstrap
src-tauri/capabilities/      Tauri ACL izinleri (pencere kapatma/destroy vb.)
```

## Sorun giderme

- **SmartScreen uyarısı** — derlemeler imzasızdır; yalnız resmî Releases sayfasından indirdiğin dosya için "Daha fazla bilgi → Yine de çalıştır" seçeneğini kullan.
- **SteamCMD penceresi görünmüyor** — bu beklenen davranıştır. SteamCMD gizli çalışır; Kuyruk sekmesini ve alttaki ilerleme çubuğunu izle. İlk çalıştırmada SteamCMD kendini güncellerken biraz sürebilir.
- **İlerleme birkaç saniye 0'da kalıyor** — SteamCMD Steam'e bağlanıyordur. Satır `BAĞLANIYOR` gösterir; yüzde staging başlayınca başlar.
- **Bağımlılık eksik** — DOĞRULA veya BAŞLAT çalıştır; kurulu modlar otomatik aktifleşir/önerilir, eksik olanlar Atölye kimliğiyle indirilebilir. Hayalet modun atölye kimliği yoksa indirme düğmesi kimliğin çözülemediğini bildirir.
- **RimWorld mod listesini yalnız Core'a sıfırladı** — oyun bunu genellikle bir mod yükleme sırasında hata verince yapar. RimUI listeyi arayüzde korur ve uyarı gösterir; **Ayarlar → Hatalar** bölümünden sorumlu modu bul, pasifleştir ve yeniden kaydet/başlat.
- **Oyun açılmıyor veya yüklemede çöküyor** — Hatalar bölümünde en yeni kaydı denetle; daha yeni RimWorld için yapılmış modlar başlatmadan önce işaretlenir, bellek yetersizliği çökmeleri açıklanır.
- **İki pencere açılmıyor** — Ayarlar ve SteamCMD tek penceredir: yeniden açma isteği mevcut pencereyi öne getirir. `RimUI.exe` ikinci kez çalıştırılırsa yeni örnek yerine ana pencere geri getirilip öne alınır.
- **Atölye görselleri yüklenmiyor** — Steam'in görsel CDN'sine internet erişimini denetle. Yüklenemeyen görsel kırık simge yerine `NO IMG` ile değiştirilir.
- **Steam istemcisi indirme yöntemi başarısız** — Steam açık olmalı ve oturum açmış hesap RimWorld'e sahip olmalıdır. Steam istemcisini kullanmak istemiyorsan SteamCMD'yi seç.
- **Linux: SteamCMD başlamıyor** — 32-bit kütüphaneleri kur (`lib32gcc-s1`) ve AppImage dosyasının çalıştırılabilir olduğundan emin ol.
- **`.deb` üzerinde uygulama içi güncelleme** — `.deb` kurulumları paketi otomatik değiştirmek yerine release sayfasını açar; yeni `.deb` dosyasını oradan indir.

## Lisans

MIT
