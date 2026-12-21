import { debugConsole } from "./services/debugConsole";
import { settingsStore } from "./store/settingsStore";
import { profileStore } from "./store/profileStore";
import { modStore } from "./store/modStore";
import { ModService } from "./services/modService";
import { modRefStore } from "./services/modRefStore";
import { isDlcModId, normalizeModId } from "./utils/modId";
import { ModList } from "./components/mod-list/ModList";
import { ModDetailPanel } from "./components/mod-list/ModDetailPanel";
import { Toast } from "./components/shared/Toast";
import { i18n } from "./services/i18nService";
import { findUpdate } from "./services/updater";
import { windowManager } from "./services/windowManager";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { listen } from "@tauri-apps/api/event";
import { open, save } from "@tauri-apps/plugin-dialog";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { buildExportContent, ExportFormat, formatExtension, parseModList, resolveImportEntries, suggestedFileName } from "./services/modListIO";
import type { ModsConfig, ModMetadata, HistoryEntry, ModProfile, ModGroup } from "./types";

type MissingDep = { dep: string; requiredBy: string[]; workshopId?: string; name?: string };
type OrderIssue = { mod: string; before: string; reason: "dependency" | "loadAfter" | "loadBefore" };

class App {
  private detailPanel: ModDetailPanel;
  /** İçe aktarma akışı — modal kapanınca sıfırlanır */
  private importState: { path: string; resolved: string[]; missing: string[] } | null = null;
  /** Dışa aktarma için önbelleklenen ModsConfig.xml (versiyon + expansion bilgisi) */
  private exportConfig: ModsConfig | null = null;
  /** UYGULA çift tıklama kilidi (IS-27) */
  private applying = false;
  /** Oyun açılışında RimWorld'ün ModsConfig'i sıfırlamasını kısa süre yok say. */
  private launchGuardUntil = 0;
  /** İlk tarama bitmeden aktif ID'leri hayalete çevirme. */
  private libraryReady = false;
  /** Pencere kapatma akışı bir kez çalışsın (IS-26) */
  private closing = false;
  /** IS-57: son yol tespitinin "bulunan/toplam" özeti */
  private detectionReport = "";

  constructor() {
    debugConsole.init();
    this.detailPanel = new ModDetailPanel("ui-inspector-content");
    this.initApp();
  }

  private async initApp() {
    console.log("Uygulama baslatildi. Arayuz sifirdan insa edilecek.");

    // Skeleton aşama göstergesini hazırla; ilk aşamayı yaz (AYARLAR OKUNUYOR)
    this.setupSkeletonStages();
    this.setLoadStage(0);

    // IS-57: Sabit kullanıcı yolları kaldırıldı. Yalnız boş/geçersiz alanlar
    // ModService.detectRimworldPaths() ile doldurulur; geçerli ayar ezilmez.
    await this.ensureRimworldPaths();

    // 🔴 ÖNCE: Profil listesini dinle ve UI'i güncelle (scan_mods'tan önce!)
    profileStore.subscribeList((profileNames: string[]) => {
      this.renderPresets(profileNames);
    });

    // Varsayılan profilleri ayarla — depo boşsa yalnızca Default olsun
    // (eski seed listesi "Varsayilan/Endustriyel Modpack/Orta Cag" yanlıştı:
    //  gerçek varsayılan "Default"dur ve loadFromStorage zaten onu üretir.)
    const currentProfiles = profileStore.getProfiles();
    if (currentProfiles.length === 0) {
      profileStore.addProfile(profileStore.getDefaultName());
    } else {
      this.renderPresets(profileStore.getProfileNames());
    }

    // SONRA: Modları tara (chunked - kademeli UI yükleme)
    const finalSettings = settingsStore.getSettings();
    if (finalSettings.rimworld_mods_path && finalSettings.db_path) {
      // Tutarlılık kontrolü için ModsConfig.xml'i oku (modlardan bağımsız).
      // IS-29: Bu kontrol ARTIK tarama bitmeden çalışmaz; kullanıcı önce listeyi görür.
      const performConsistencyCheck = async () => {
        if (!finalSettings.rimworld_config_path) return;
        try {
          const config = await ModService.readModsConfig(finalSettings.rimworld_config_path);
          console.log("[DEBUG main.ts] ModsConfig.xml okundu - aktif mod sayisi:", config.active_mods.length);

          const diskMods = config.active_mods.map(m => m.toLowerCase());

          const lastSelected = profileStore.getLastSelectedName();
          const lastProfile = lastSelected
            ? profileStore.getProfiles().find(p => p.name === lastSelected)
            : undefined;

          // Disk imzası: içerik değişirse modal yeniden sorar.
          // "Profili koru" cevabı bu imza için bir kez verilir (localStorage işareti).
          const diskHash = [...diskMods].sort().join("|") || "__empty__";
          const ackKey = `rimui_consistency_ack:${lastProfile?.name ?? "__none__"}`;
          const readAck = () => { try { return localStorage.getItem(ackKey); } catch { return null; } };
          const setAck = (v: string) => { try { localStorage.setItem(ackKey, v); } catch {} };
          const clearAck = () => { try { localStorage.removeItem(ackKey); } catch {} };

          const isConsistent = lastProfile &&
            JSON.stringify([...lastProfile.active_mods].sort()) === JSON.stringify([...diskMods].sort());

          if (isConsistent) {
            clearAck();
            if (lastProfile) modStore.loadWorkspaceFromProfile(lastProfile);
            console.log("[DEBUG main.ts] Tutarli profil yuklendi:", lastProfile?.name);
          } else if (lastProfile && !lastProfile.isDefault) {
            // 🔴 Çakışma: kullanıcıya SOR (sessizce Default'a atlama)
            const acked = readAck() === diskHash;
            if (acked) {
              // Kullanıcı bu disk içeriği için "profili koru" demişti; tekrar sorma.
              modStore.loadWorkspaceFromProfile(lastProfile);
            } else {
              const useDisk = await this.showConsistencyModal(lastProfile.name, diskMods, lastProfile.active_mods);
              if (useDisk) {
                clearAck();
                lastProfile.active_mods = diskMods;
                profileStore.saveActiveToProfile(lastProfile.name, diskMods);
                modStore.loadWorkspaceFromProfile(lastProfile);
              } else {
                // "USE PROFILE" veya Esc: bu disk imzası için bir daha sorma.
                setAck(diskHash);
                modStore.loadWorkspaceFromProfile(lastProfile);
              }
            }
          } else {
            // Default (veya profil yok): diski Default'a yansıt
            const defaultProfile = profileStore.getProfiles().find(p => p.isDefault);
            if (defaultProfile) {
              profileStore.selectProfile(defaultProfile.name);
              defaultProfile.active_mods = diskMods;
              modStore.loadWorkspaceFromProfile(defaultProfile);
              profileStore.saveActiveToProfile(defaultProfile.name, diskMods);
            }
          }

          this.updateProfileLabel(profileStore.getSelectedName());
        } catch (err) {
          console.warn("[DEBUG main.ts] ModsConfig.xml okunamadi:", err);
        } finally {
          this.updateApplyButtonState();
          this.updatePresetActionButtons();
        }
      };

      let consistencyStarted = false;
      const runConsistencyCheck = () => {
        if (consistencyStarted) return;
        consistencyStarted = true;
        void performConsistencyCheck();
      };

      // Rust tarama ilerlemesini dinle → skeleton'da canlı "x / y" göster
      listen<{ current: number; total: number }>("mods-scan-progress", (e) => {
        this.setLoadStage(2, `${e.payload.current} / ${e.payload.total}`);
      }).catch(() => {});

      // Modları chunk chunk yükle (Rust tek seferde gönderir, frontend kademeli işler)
      this.setLoadStage(2);
      ModService.scanMods(finalSettings.rimworld_mods_path, finalSettings.db_path)
        .then(mods => {
          console.log("[DEBUG main.ts] scanMods sonucu - toplam mod:", mods.length);

          // Veri geldi → son aşama: arayüz inşası (chunk'lar)
          this.setLoadStage(3);

          const chunkSize = 100;
          let index = 0;
          this.updateLoadingProgress(0, mods.length);

          const finishLoading = () => {
            console.log(`[DEBUG main.ts] Tum modlar yuklendi (${mods.length})`);

            // dead_mods kontrolü
            const allLoadedMods = modStore.getMods();
            const loadedIds = new Set(allLoadedMods.map(m => m.package_id.toLowerCase()));
            const selectedProfile = profileStore.getActiveProfile();
            if (selectedProfile?.dead_mods) {
              selectedProfile.dead_mods.forEach(id => {
                if (!loadedIds.has(id.toLowerCase())) {
                  modStore.markModAsDead(id.toLowerCase());
                }
              });
            }

            // Aktif listede olup diskte bulunmayan her mod için hayalet kart.
            this.libraryReady = true;
            this.ensureActiveGhosts();
            this.persistActiveRefs();

            // Gerçek yükleme bitti — per-panel göstergeleri kapat
            this.updateLoadingProgress(mods.length, mods.length);
            this.hideShelfLoading();
            this.updateApplyButtonState();
            // IS-29: tutarlılık modalı ancak liste görünür olduktan sonra açılır.
            runConsistencyCheck();
          };

          const loadNextChunk = () => {
            const chunk = mods.slice(index, index + chunkSize);
            if (chunk.length === 0) {
              finishLoading();
              return;
            }
            modStore.addModsChunk(chunk);
            index += chunkSize;
            this.updateLoadingProgress(Math.min(index, mods.length), mods.length);
            setTimeout(loadNextChunk, 0); // UI'a nefes aldır
          };

          // İlk chunk'ı hemen yükle, sonrakiler setTimeout ile
          const firstChunk = mods.slice(0, chunkSize);
          modStore.addModsChunk(firstChunk);
          index = chunkSize;
          this.updateLoadingProgress(Math.min(index, mods.length), mods.length);
          if (mods.length > chunkSize) {
            setTimeout(loadNextChunk, 0);
          } else {
            finishLoading();
          }
        })
        .catch(err => {
          console.error("[DEBUG main.ts] Modlar taranirken hata:", err);
          this.hideShelfLoading();

          // Tarama başarısız: son seçili paketin kayıtlı çalışma alanını yükle
          const lastSelected = profileStore.getLastSelectedName();
          const lastProfile = lastSelected
            ? profileStore.getProfiles().find(p => p.name === lastSelected)
            : profileStore.getProfiles().find(p => p.isDefault);
          if (lastProfile) {
            modStore.loadWorkspaceFromProfile(lastProfile);
            this.updateProfileLabel(lastProfile.name);
          }
          this.updateApplyButtonState();
        });
    } else {
      // Yollar ayarlı değil — per-panel göstergeleri kapat ve yönlendirme göster
      this.hideShelfLoading();
      this.showSetupRequired();
    }

    // Not: "mods_chunk" event dinleyicisi kaldırıldı — Rust tarafı bu event'i
    // hiç emit etmiyor; tarama tek seferde döndürülüp frontend'te chunk'lara ayrılıyor.

    // RimSort Watchdog
    this.setupModsConfigWatcher();

    // SteamCMD penceresi indirme bitince yayın yapar → kütüphaneyi arka planda tazele
    listen("mods-library-changed", () => { void this.refreshLibraryQuiet(); }).catch(() => {});

    // Elle yenileme düğmeleri (kütüphane + aktif rafı) — aynı veri kaynağından yeniden tarar
    for (const btnId of ["btn-refresh-library", "btn-refresh-active"]) {
      document.getElementById(btnId)?.addEventListener("click", () => {
        void this.refreshLibraryQuiet(document.getElementById(btnId));
      });
    }

    // Ayarlar penceresinden yapılan değişiklikleri ana pencereye yansıt
    this.setupSettingsSync();

    new ModList("ui-active-shelves", "ui-library-shelves", this.detailPanel);

    // Dil değişince tüm arayüz metinlerini güncelle + başlangıçta uygula
    document.addEventListener('lang-changed', () => {
      i18n.applyI18n();
      this.detailPanel.refresh();
      this.updateProfileLabel();
      this.updateApplyButtonState();
      this.renderPresets(profileStore.getProfileNames());
      this.updatePresetActionButtons();
    });
    i18n.applyI18n();
    // Ayarlar penceresinden dil değişince Tauri olayıyla anında güncelle
    listen<{ lang: string }>('language-changed', (event) => {
      const lang = event.payload?.lang;
      if (lang && lang !== i18n.getCurrentLang()) i18n.setLanguage(lang);
    }).catch(() => {});
    // Ayarlar/SteamCMD penceresinden dil değişince (same-origin localStorage) bu pencereyi de güncelle
    window.addEventListener('storage', (e) => {
      if (e.key === 'app_lang') i18n.setLanguage(e.newValue || 'tr');
    });

    // Workspace değişince preset ışıklarını ve aksiyon butonlarını güncelle (senkron durumu)
    modStore.subscribeActiveMods(() => {
      this.persistActiveRefs();
      this.ensureActiveGhosts();
      this.renderPresets(profileStore.getProfileNames());
      this.updatePresetActionButtons();
      this.updateUndoRedoButtons();
      this.updateApplyButtonState();
    });
    this.updatePresetActionButtons();
    this.updateApplyButtonState();

    await this.setupUIListeners();
    this.setupSplitters();

    // Varsayılan klasörün o anki hâli: pencere öne gelince ve dakikada bir tara.
    window.addEventListener("focus", () => { void this.refreshLibraryQuiet(); });
    window.setInterval(() => {
      if (!document.hidden) void this.refreshLibraryQuiet();
    }, 60000);
    window.addEventListener("rimui:refresh-library", () => { void this.refreshLibraryQuiet(); });
  }

  // ============================================================
  // IS-57 — RIMWORLD YOLU: SABİT KULLANICI YOLU YOK
  // ============================================================

  /**
   * Yalnızca boş veya geçersiz ayar alanlarını `detectRimworldPaths` ile doldurur.
   * Mevcut geçerli ayar ASLA ezilmez. Tespit sonucu "bulunan/toplam" olarak loglanır.
   */
  private async ensureRimworldPaths(): Promise<void> {
    const settings = settingsStore.getSettings();
    const needsMods = !this.isUsablePath(settings.rimworld_mods_path);
    const needsConfig = !this.isUsablePath(settings.rimworld_config_path);
    const needsExe = !this.isUsablePath(settings.rimworld_exe_path);
    if (!needsMods && !needsConfig && !needsExe) return;

    try {
      const detected = await ModService.detectRimworldPaths();
      const found = [detected.mods_path, detected.config_path, detected.executable_path]
        .filter((p): p is string => !!p).length;
      this.detectionReport = `${found}/3 yol bulundu`;
      console.log(`[main.ts] RimWorld yol tespiti: ${this.detectionReport}`);

      const current = settingsStore.getSettings();
      const update: Partial<typeof current> = {};
      if (needsMods && detected.mods_path) update.rimworld_mods_path = detected.mods_path;
      if (needsConfig && detected.config_path) update.rimworld_config_path = detected.config_path;
      if (needsExe && detected.executable_path) update.rimworld_exe_path = detected.executable_path;
      if (Object.keys(update).length > 0) {
        settingsStore.setSettings({ ...current, ...update } as typeof current);
      }
    } catch (err) {
      console.warn("[main.ts] RimWorld yolu tespiti basarisiz:", err);
    }
  }

  /** Boş veya mutlak yol biçiminde olmayan değerleri geçersiz sayar. */
  private isUsablePath(value: string | undefined): boolean {
    const path = (value || "").trim();
    if (!path) return false;
    return /^[a-zA-Z]:[\\/]/.test(path) || path.startsWith("/") || path.startsWith("\\\\");
  }

  /** Yol yoksa tam sayfa yönlendirme: Klasör seç / Ayarları aç. Atlanabilir. */
  private showSetupRequired(): void {
    if (document.getElementById("setup-required-overlay")) return;
    const overlay = document.createElement("div");
    overlay.id = "setup-required-overlay";
    overlay.className = "industrial-popup-overlay";
    overlay.innerHTML = `
      <div class="industrial-popup preset-modal relative" role="dialog" aria-modal="true">
        <button type="button" id="setup-close" class="absolute top-2 right-2 p-1 leading-none text-lg text-slate-400 hover:text-rust-light focus:outline-none" aria-label="${i18n.t('toast_close_aria')}" title="${i18n.t('toast_close_aria')}">×</button>
        <h3 class="pr-8">${i18n.t('setup_title')}</h3>
        <p class="text-xs text-slate-400 leading-relaxed mb-4">
          ${i18n.t('setup_desc')}
        </p>
        <div id="setup-detected" class="text-[10px] font-mono text-slate-400 mb-2"></div>
        <div class="industrial-popup-actions">
          <button type="button" class="btn-cancel" id="setup-skip">${i18n.t('setup_skip')}</button>
          <button type="button" class="btn-cancel" id="setup-open-settings">${i18n.t('setup_open_settings')}</button>
          <button type="button" class="btn-confirm" id="setup-pick-folder">${i18n.t('setup_pick_folder')}</button>
        </div>
      </div>`;
    document.body.appendChild(overlay);

    const close = () => {
      document.removeEventListener("keydown", onKeydown);
      overlay.remove();
    };
    function onKeydown(event: KeyboardEvent) {
      if (event.key === "Escape") close();
    }
    document.addEventListener("keydown", onKeydown);

    const settings = settingsStore.getSettings();
    const detectedEl = overlay.querySelector("#setup-detected");
    if (detectedEl) {
      const parts: string[] = [];
      if (this.detectionReport) parts.push(i18n.t("setup_detected_prefix").replace("{detail}", this.detectionReport));
      parts.push(settings.rimworld_config_path
        ? `ModsConfig: ${settings.rimworld_config_path}`
        : i18n.t("setup_config_missing"));
      detectedEl.textContent = parts.join(" · ");
    }

    const skip = () => {
      close();
      Toast.show(i18n.t("toast_no_folder_selected"), "warning");
    };
    overlay.querySelector("#setup-close")?.addEventListener("click", skip);
    overlay.querySelector("#setup-skip")?.addEventListener("click", skip);
    overlay.querySelector("#setup-open-settings")?.addEventListener("click", () => {
      close();
      windowManager.open("settings");
    });
    overlay.querySelector("#setup-pick-folder")?.addEventListener("click", async () => {
      try {
        let defaultPath = settingsStore.getSettings().rimworld_mods_path?.trim() || "";
        if (!defaultPath) {
          try {
            const detected = await ModService.detectRimworldPaths();
            defaultPath = detected.mods_path || detected.game_path || "";
          } catch {
            // Tespit başarısız: bilinen Steam varsayılanına düş.
          }
        }
        if (!defaultPath) {
          defaultPath = "C:\\Program Files (x86)\\Steam\\steamapps\\common\\RimWorld\\Mods";
        }
        const folder = await open({
          directory: true,
          multiple: false,
          title: i18n.t("setup_select_folder_title"),
          defaultPath,
        });
        if (typeof folder !== "string") return;
        const current = settingsStore.getSettings();
        settingsStore.setSettings({ ...current, rimworld_mods_path: folder });
        window.location.reload();
      } catch (err) {
        Toast.show(i18n.t("toast_folder_select_failed") + " " + err, "error");
      }
    });
  }

  /** Profil etiketini tek biçimde yazar (innerHTML yok). */
  private updateProfileLabel(name?: string | null): void {
    const label = document.getElementById("active-profile-label");
    if (!label) return;
    const resolved = (name || profileStore.getSelectedName() || profileStore.getDefaultName()).toUpperCase();
    const prefix = i18n.t("profile_prefix");
    label.textContent = `${prefix} ${resolved}`;
  }

  // ============================================================
  // SKELETON AŞAMA GÖSTERGESİ
  // Veri alım hattının hangi aşamada olduğunu iki raftaki
  // skeleton üzerinde canlı olarak gösterir.
  // ============================================================
  private static readonly LOAD_STAGES = [
    "loading_stage_1", // AYARLAR OKUNUYOR
    "loading_stage_2", // PROFİL DOGRULANIYOR
    "loading_stage_3", // MOD KLASORLERI TARANIYOR
    "loading_stage_4"  // ARAYUZ INSAA EDILIYOR
  ];

  /** Skeleton'lardaki adım noktalarını (4 aşama) bir kez oluşturur. */
  private setupSkeletonStages(): void {
    for (const stepsId of ["library-skeleton-steps", "active-skeleton-steps"]) {
      const steps = document.getElementById(stepsId);
      if (!steps) continue;
      steps.innerHTML = "";
      for (let i = 0; i < App.LOAD_STAGES.length; i++) {
        const dot = document.createElement("div");
        dot.className = "skeleton-step-dot";
        dot.dataset.step = String(i);
        steps.appendChild(dot);
      }
    }
  }

  /**
   * Aktif aşamayı günceller. `detail` varsa (örn. "12 / 48") aşama adına eklenir.
   * Skeleton DOM'dan kalktıysa sessizce yok sayar.
   */
  private setLoadStage(stageIndex: number, detail?: string): void {
    const stageKey = App.LOAD_STAGES[stageIndex];
    if (!stageKey) return;
    const label = detail ? `${i18n.t(stageKey)} · ${detail}` : i18n.t(stageKey);
    for (const id of ["library-skeleton-stage", "active-skeleton-stage"]) {
      const el = document.getElementById(id);
      if (el) el.textContent = label;
    }
    for (const stepsId of ["library-skeleton-steps", "active-skeleton-steps"]) {
      document.querySelectorAll<HTMLDivElement>(`#${stepsId} .skeleton-step-dot`).forEach((dot) => {
        const idx = Number(dot.dataset.step);
        dot.classList.toggle("done", idx < stageIndex);
        dot.classList.toggle("active", idx === stageIndex);
      });
    }
  }

  /** Gerçek tarama ilerlemesini raf başlıklarındaki çubuklara yansıt (tam ekran yok) */
  private updateLoadingProgress(loaded: number, total: number): void {
    const safeLoaded = Math.max(0, Math.min(loaded, total));
    const pct = total > 0 ? Math.round((safeLoaded / total) * 100) : 0;
    const countText = `${safeLoaded} / ${total} MOD`;

    // Kütüphane + aktif raf başlıklarındaki çubuklar
    const bars: Array<[string, string, string]> = [
      ["library-loading", "library-loading-bar", "library-loading-count"],
      ["active-loading", "active-loading-bar", "active-loading-count"]
    ];
    for (const [barId, fillId, countId] of bars) {
      const bar = document.getElementById(barId);
      if (bar) bar.style.display = "flex";
      const fill = document.getElementById(fillId);
      if (fill) fill.style.width = `${pct}%`;
      const count = document.getElementById(countId);
      if (count) count.textContent = countText;
    }

    // Detay paneli yükleme göstergesi
    const insp = document.getElementById("inspector-loading");
    if (insp) insp.style.display = "flex";
  }

  /** Yükleme bittiğinde per-panel göstergeleri kaldır */
  private hideShelfLoading(): void {
    for (const id of ["library-skeleton", "active-skeleton"]) {
      const el = document.getElementById(id);
      if (el) el.remove();
    }
    const insp = document.getElementById("inspector-loading");
    if (insp) insp.style.display = "none";
    // İlerleme çubuklarını kısa gecikmeyle gizle (kullanıcı son yüzdeyi görür)
    setTimeout(() => {
      for (const id of ["library-loading", "active-loading"]) {
        const el = document.getElementById(id);
        if (el) el.style.display = "none";
      }
    }, 500);
  }

  /** Ayarlar penceresi aynı origin'i paylaştığı için localStorage 'storage' event'i
   * diğer pencerede setItem yapıldığında tetiklenir. */
  private setupSettingsSync() {
    window.addEventListener("storage", (e) => {
      if (e.key === "app_settings") {
        settingsStore.reloadFromStorage();
        console.log("[main.ts] Ayarlar penceresinden güncelleme alındı.");
      }
    });
  }

  /**
   * Arka plan kütüphane tazelemesi — SteamCMD penceresinden "mods-library-changed"
   * eventi gelince çalışır. Skeleton/overlay göstermez; SQLite önbellek sayesinde
   * hızlıdır, sadece farkları uygular (syncMods).
   */
  private refreshingLibrary = false;
  private async refreshLibraryQuiet(busyEl?: HTMLElement | null): Promise<void> {
    if (this.refreshingLibrary) return;
    const s = settingsStore.getSettings();
    if (!s.rimworld_mods_path || !s.db_path) return;
    // İlk yükleme hâlâ sürüyorsa karışmasın
    if (modStore.isLoading()) return;
    this.refreshingLibrary = true;
    busyEl?.classList.add("spinning");
    try {
      const mods = await ModService.scanMods(s.rimworld_mods_path, s.db_path);
      const res = modStore.syncMods(mods);
      this.ensureActiveGhosts();
      this.persistActiveRefs();
      if (res.added > 0 || res.removed > 0) {
        Toast.show(i18n.t("toast_library_sync_added").replace("{n}", String(res.added)), "success");
      }
      console.log("[main.ts] Kütüphane arka planda senkronize edildi:", res);
    } catch (err) {
      console.warn("[main.ts] Arka plan kütüphane tazelemesi başarısız:", err);
    } finally {
      this.refreshingLibrary = false;
      busyEl?.classList.remove("spinning");
    }
  }

  /** Aktif modların ad + workshop ID eşlemesini sakla (silinince yeniden indirmek için). */
  private persistActiveRefs(): void {
    if (!this.libraryReady) return;
    const refs = modStore
      .getActiveProfileMods()
      .map(id => modStore.findMod(id))
      .filter((m): m is ModMetadata => !!m && m.isDead !== true);
    if (refs.length > 0) modRefStore.saveMany(refs);
  }

  /** Aktif listede olup diskte bulunmayan modlar için hayalet kayıt üret. */
  private ensureActiveGhosts(): void {
    if (!this.libraryReady) return;
    const live = new Set(
      modStore
        .getMods()
        .filter(m => m.isDead !== true)
        .map(m => normalizeModId(m.package_id))
    );
    for (const rawId of modStore.getActiveProfileMods()) {
      const id = normalizeModId(rawId);
      if (live.has(id)) continue;
      const ref = modRefStore.get(id);
      modStore.markModAsDead(id, ref?.name, ref?.workshop_id);
    }
  }

  // RimSort Watchdog: ModsConfig.xml değişikliklerini dinle
  private setupModsConfigWatcher() {
    let debounceTimer: number | undefined;
    let latestConfig: ModsConfig | null = null;

    listen<ModsConfig>("mods-config-changed", (event) => {
      latestConfig = event.payload;
      if (debounceTimer !== undefined) window.clearTimeout(debounceTimer);

      // Atomic write tek yazmada birden fazla event üretir; sonuncuyu uygula.
      debounceTimer = window.setTimeout(() => {
        debounceTimer = undefined;
        const config = latestConfig;
        latestConfig = null;
        if (!config) return;

        // RimWorld, mod yükleme hatasında ModsConfig.xml'i yalnız Core'a
        // sıfırlayıp yeniden başlıyor. Bu sırada kullanıcının aktif listesini
        // silme; önceki workspace/profile korunur.
        const rawActive = config.active_mods;
        const coreOnly = rawActive.length === 1 &&
          rawActive[0].toLowerCase() === "ludeon.rimworld";
        if (coreOnly && Date.now() < this.launchGuardUntil) {
          console.warn("RimWorld, mod yükleme hatası nedeniyle ModsConfig.xml'i sıfırladı; mevcut liste korundu.");
          Toast.show(i18n.t("toast_game_reset_config"), "warning");
          return;
        }

        const allMods = modStore.getMods();
        const validActiveMods = config.active_mods.filter(id =>
          allMods.some(m => m.package_id.toLowerCase() === id.toLowerCase())
        );

        // Aynı liste zaten yüklüyse toast/profil yazımı üretme.
        const current = modStore.getActiveProfileMods();
        const sameList = current.length === validActiveMods.length &&
          current.every((id, i) => id === validActiveMods[i]);
        if (sameList) return;

        console.log("ModsConfig.xml degisti (watchdog), aktif modlar:", validActiveMods.length);
        modStore.setActiveProfileMods(validActiveMods);

        // Aktif profili de güncelle — tutarlılık zinciri (profil eski kalmamalı)
        const activeProfile = profileStore.getActiveProfile();
        if (activeProfile) {
          profileStore.saveActiveToProfile(activeProfile.name, validActiveMods);
        }

        Toast.show(
          i18n.t("toast_config_changed").replace("{count}", String(validActiveMods.length)),
          "info"
        );
      }, 250);
    }).catch(err => {
      console.warn("mods-config-changed event listener kurulamadi:", err);
    });
  }

  // ModsConfig.xml'e kaydet (BAŞLAT butonu için)
  private async saveWorkspaceToModsConfig() {
    const settings = settingsStore.getSettings();
    if (!settings.rimworld_config_path) {
      Toast.show(i18n.t("toast_config_path_missing"), "error");
      return false;
    }

    // IS-27: Otomatik sıralama UYGULA'dan çıkarıldı; sıralama yalnız SIRALA'da.
    // Kullanıcının elle kurduğu sıra olduğu gibi yazılır.
    const activeMods = modStore.getActiveProfileMods();
    if (activeMods.length === 0) {
      Toast.show(i18n.t("toast_active_empty_apply"), "warning");
      return false;
    }

    let currentVersion: string | undefined;
    let currentKnownExpansions: string[] = [];

    try {
      const currentConfig = await ModService.readModsConfig(settings.rimworld_config_path);
      currentVersion = currentConfig.version;
      currentKnownExpansions = currentConfig.known_expansions || [];
    } catch {
      console.warn("Mevcut ModsConfig.xml okunamadi, varsayilan degerlerle kaydediliyor");
    }

    try {
      await ModService.saveModsConfig(settings.rimworld_config_path, {
        active_mods: activeMods,
        version: currentVersion,
        known_expansions: currentKnownExpansions
      });
      Toast.show(i18n.t("toast_order_saved"), "success");
      return true;
    } catch (err: any) {
      Toast.show(i18n.t("toast_save_failed") + " " + err.toString(), "error");
      return false;
    }
  }

  /**
   * "UYGULA" — workspace'i ModsConfig.xml'e yazar ve Default profiline işler.
   * Default'un geçmişine yeni bir 'apply' adımı ekler (30 limit).
   * IS-27: boş liste yazmaz, çift tıklama tek yazma üretir.
   */
  private async handleApplyToGame(): Promise<boolean> {
    if (this.applying) return false;
    if (modStore.getActiveProfileMods().length === 0) {
      Toast.show(i18n.t("toast_active_empty_launch"), "warning");
      this.updateApplyButtonState();
      return false;
    }

    this.applying = true;
    try {
      const saved = await this.saveWorkspaceToModsConfig();
      if (!saved) return false;

      const workspace = modStore.getActiveProfileMods();
      const defaultProfile = profileStore.getProfiles().find(p => p.isDefault);
      if (defaultProfile) {
        profileStore.saveActiveToProfile(
          defaultProfile.name,
          workspace,
          modStore.getGroupsForProfile()
        );
        profileStore.recordSnapshot(defaultProfile.name, 'apply', workspace);
      }
      Toast.show(i18n.t('toast_applied'), "success");
      this.renderPresets(profileStore.getProfileNames());
      this.updatePresetActionButtons();
      return true;
    } finally {
      this.applying = false;
      this.updateApplyButtonState();
    }
  }

  /**
   * "PRESETE KAYDET" — workspace'i aktif presete yazar ve preset'in kendi
   * geçmişine 'preset_save' adımı ekler (kayıtlı son hali olur).
   * Dönüş: yazma başarılı mı? (IS-41 "Kaydet ve geç" bu sonuca bağlıdır.)
   */
  private handleSavePreset(): boolean {
    const activeProfile = profileStore.getActiveProfile();
    if (!activeProfile || activeProfile.isDefault) {
      Toast.show(i18n.t('toast_no_active_preset'), "info");
      return false;
    }
    const workspace = modStore.getActiveProfileMods();
    const ok = profileStore.saveActiveToProfile(
      activeProfile.name,
      workspace,
      modStore.getGroupsForProfile()
    );
    if (!ok) return false;
    profileStore.recordSnapshot(activeProfile.name, 'preset_save', workspace);
    Toast.show(i18n.t('toast_preset_saved').replace('{name}', activeProfile.name).replace('{count}', String(workspace.length)), "success");
    this.renderPresets(profileStore.getProfileNames());
    this.updatePresetActionButtons();
    return true;
  }

  /**
   * Aktif çalışma alanını seçili pakete yazar. Default pakette de çalışır
   * (Default'un kaydı oyun dosyasına yazılan son durumdur).
   */
  private saveWorkspaceToActiveProfile(profile?: ModProfile): boolean {
    const active = profile ?? profileStore.getActiveProfile();
    if (!active) return false;
    if (active.isDefault) {
      return profileStore.saveActiveToProfile(active.name, modStore.getActiveProfileMods());
    }
    return this.handleSavePreset();
  }

  /**
   * "KAYDET & UYGULA" — presete kaydeder + Default'a yeni aşama olarak uygular.
   */
  private async handleSaveAndApplyPreset(): Promise<void> {
    const activeProfile = profileStore.getActiveProfile();
    if (!activeProfile || activeProfile.isDefault) {
      Toast.show(i18n.t('toast_no_active_preset'), "info");
      return;
    }
    if (!this.handleSavePreset()) return;
    const ok = await this.handleApplyToGame();
    if (ok) {
      Toast.show(i18n.t('toast_preset_applied').replace('{name}', activeProfile.name), "success");
    }
  }

  /** Workspace ile profilin kayıtlı içeriği birebir eşleşiyor mu? */
  private isWorkspaceSynced(profile: ModProfile | undefined): boolean {
    if (!profile) return false;
    const saved = (profile.active_mods || []).map(id => id.toLowerCase());
    const workspace = modStore.getActiveProfileMods().map(id => id.toLowerCase());
    if (saved.length !== workspace.length) return false;
    for (let i = 0; i < saved.length; i++) {
      if (saved[i] !== workspace[i]) return false;
    }
    return true;
  }

  /**
   * Kaydet menüsündeki paket satırları yalnız Default dışı pakette görünür.
   * `hidden!` bilinçli: `.context-menu-item` display:flex kuralını ezmek için.
   */
  private updatePresetActionButtons(): void {
    const activeProfile = profileStore.getActiveProfile();
    const isDefault = !activeProfile || activeProfile.isDefault || activeProfile.name === 'Default';
    const btnSave = document.getElementById('btn-save-preset');
    const btnApply = document.getElementById('btn-save-apply-preset');
    btnSave?.classList.toggle('hidden!', isDefault);
    btnApply?.classList.toggle('hidden!', isDefault);
  }

  /** IS-27: boş listede UYGULA devre dışı + açıklayıcı tooltip. */
  private updateApplyButtonState(): void {
    const empty = modStore.getActiveProfileMods().length === 0;
    for (const id of ["btn-save-config", "btn-save-main"]) {
      const btn = document.getElementById(id) as HTMLButtonElement | null;
      if (!btn) continue;
      btn.disabled = empty;
      btn.title = empty
        ? i18n.t("save_empty_title")
        : i18n.t("save_main_title");
    }
  }

  private getPresetColor(name: string): string {
    const colors = [
      "#b35d2d",
      "#4a7a4a",
      "#2a5a8a",
      "#7a2a8a",
      "#8b2e2e",
      "#7a7a2a",
      "#2a8a8a"
    ];
    let hash = 0;
    for (let i = 0; i < name.length; i++) {
      hash = name.charCodeAt(i) + ((hash << 5) - hash);
    }
    const index = Math.abs(hash) % colors.length;
    return colors[index];
  }

  /** Preset hover etiketi: fixed katman; scroll/taşma üretmez. */
  private showPresetHoverLabel(name: string, btn: HTMLElement, color: string): void {
    let label = document.getElementById("preset-hover-label");
    if (!label) {
      label = document.createElement("div");
      label.id = "preset-hover-label";
      label.className = "preset-hover-label";
      label.setAttribute("aria-hidden", "true");
      document.body.appendChild(label);
    }
    const rect = btn.getBoundingClientRect();
    label.textContent = name;
    label.style.top = `${rect.top}px`;
    // Etiket düğmenin solundan başlar; düğmeyi tamamen örter, arkadaki harf görünmez
    label.style.left = `${rect.left}px`;
    label.style.width = `${Math.max(140, rect.width + 108)}px`;
    label.style.borderLeftColor = color;
    label.classList.add("is-visible");
  }

  private hidePresetHoverLabel(): void {
    document.getElementById("preset-hover-label")?.classList.remove("is-visible");
  }

  private renderPresets(profiles: string[]) {
    // Yeniden çizimde eski buton DOM'dan düşer; mouseleave tetiklenmez, etiketi kapat
    this.hidePresetHoverLabel();
    const container = document.getElementById("preset-container");
    if (!container) return;
    container.innerHTML = "";

    const activeProfileName = profileStore.getSelectedName();

    profiles.forEach(presetName => {
      const wrapper = document.createElement("div");
      wrapper.className = "preset-btn-wrapper";

      const btn = document.createElement("button");
      btn.className = "preset-btn";
      // Açıklama + mod sayısı tooltip'i
      const profileData = profileStore.getProfiles().find(p => p.name === presetName);
      const modCount = profileData?.active_mods?.length ?? 0;
      const desc = profileData?.description?.trim();
      let ariaLabel = desc
        ? `${presetName} — ${desc} (${modCount} mod)`
        : `${presetName} (${modCount} mod)`;

      const firstLetter = presetName.charAt(0).toUpperCase();
      const color = this.getPresetColor(presetName);

      btn.style.borderLeft = `3px solid ${color}`;

      btn.addEventListener("mouseenter", () => this.showPresetHoverLabel(presetName, btn, color));
      btn.addEventListener("mouseleave", () => this.hidePresetHoverLabel());
      btn.addEventListener("focus", () => this.showPresetHoverLabel(presetName, btn, color));
      btn.addEventListener("blur", () => this.hidePresetHoverLabel());

      const letterSpan = document.createElement("span");
      letterSpan.className = "font-mono font-bold";
      letterSpan.style.color = color;
      letterSpan.innerText = firstLetter;

      const nameSpan = document.createElement("span");
      nameSpan.className = "preset-name-tag text-slate-300";
      nameSpan.innerText = presetName;

      btn.appendChild(letterSpan);
      btn.appendChild(nameSpan);

      // Sağlık göstergesi (sağlıksız preset'lerde renkli nokta)
      if (profileData && profileData.health && profileData.health !== 'normal') {
        const healthDot = document.createElement("span");
        healthDot.className = "preset-health-dot";
        healthDot.style.marginLeft = "auto";
        healthDot.style.marginRight = "4px";
        healthDot.style.width = "6px";
        healthDot.style.height = "6px";
        healthDot.style.borderRadius = "50%";
        healthDot.style.flexShrink = "0";
        healthDot.style.display = "none"; /* hidden by default, shown on hover */
        if (profileData.health === 'has_kayip') {
          healthDot.style.backgroundColor = "#f9a825";
          healthDot.style.boxShadow = "0 0 4px #f9a825";
          ariaLabel = `${presetName} (${i18n.t('preset_kayip')})`;
        } else if (profileData.health === 'bozuk') {
          healthDot.style.backgroundColor = "#8b2e2e";
          healthDot.style.boxShadow = "0 0 4px #8b2e2e";
          ariaLabel = `${presetName} (${i18n.t('preset_bozuk')})`;
        }
        btn.appendChild(healthDot);
      }

      // Aktif preset göstergesi — yeşil: senkron (kullanımda), sarı: değiştirildi
      if (activeProfileName === presetName) {
        const synced = this.isWorkspaceSynced(profileData);
        const activeDot = document.createElement("span");
        activeDot.className = "preset-active-dot";
        activeDot.style.width = "8px";
        activeDot.style.height = "8px";
        activeDot.style.borderRadius = "50%";
        activeDot.style.marginLeft = "auto";
        activeDot.style.marginRight = "4px";
        activeDot.style.flexShrink = "0";
        activeDot.style.backgroundColor = synced ? "#34d399" : "#fbbf24";
        activeDot.style.boxShadow = synced ? "0 0 6px #34d399" : "0 0 6px #fbbf24";
        btn.appendChild(activeDot);
        ariaLabel = `${presetName} (${i18n.t('preset_in_use')}${synced ? '' : ` - ${i18n.t('preset_modified')}`})`;
        btn.classList.add('preset-active');
      }

      btn.setAttribute("aria-label", ariaLabel);

      // Tıklayınca profili yükle — IS-41: kirli çalışma varsa önce onay sorulur.
      btn.addEventListener("click", () => {
        void this.switchToProfile(presetName);
      });

      // Sağ tık menüsü
      btn.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        this.showPresetContextMenu(e, presetName);
      });

      wrapper.appendChild(btn);
      container.appendChild(wrapper);
    });
  }

  /**
   * IS-41 — Paket geçişi. Kaydedilmemiş çalışma varsa üç seçenekli dialog:
   * [Kaydet ve geç] [Geç ve kaybet] [Vazgeç]. Escape vazgeçer.
   */
  private async switchToProfile(targetName: string): Promise<void> {
    const active = profileStore.getActiveProfile();
    const alreadySelected = profileStore.getSelectedName() === targetName;
    // Aynı pakete tıklamak kaydedilmemiş çalışmayı silmez.
    if (alreadySelected) return;

    if (active && !this.isWorkspaceSynced(active)) {
      const decision = await this.showUnsavedSwitchDialog(active, targetName);
      if (decision === "cancel") return;
      if (decision === "save") {
        if (!this.saveWorkspaceToActiveProfile(active)) return;
      } else if (decision === "discard") {
        this.recordDiscardedWorkspace(active);
      }
    }

    const profile = profileStore.getProfiles().find(p => p.name === targetName);
    if (!profile) return;
    profileStore.selectProfile(profile.name);
    modStore.loadWorkspaceFromProfile(profile);
    this.updateProfileLabel(profile.name);
    this.updatePresetActionButtons();
    this.updateApplyButtonState();
    this.renderPresets(profileStore.getProfileNames());
  }

  /**
   * IS-41 — "Geç ve kaybet": eski çalışma undo yığınına yazılır; geri al
   * bildirimi eski paketi yeniden seçip çalışmayı döndürür.
   */
  private recordDiscardedWorkspace(active: ModProfile): void {
    const dirty = [...modStore.getActiveProfileMods()];
    const saved = [...(active.active_mods || [])];
    profileStore.commitWorkspace(active.name, {
      activeMods: saved,
      historyEntry: {
        type: "apply",
        changed_ids: [],
        old_active_mods: dirty,
        new_active_mods: saved,
        timestamp: Date.now()
      }
    });
    this.showUndoToast(`${active.name}: kaydedilmemiş değişiklikler geçildi`, () => {
      const fresh = profileStore.getProfiles().find(p => p.name === active.name);
      if (!fresh) return;
      profileStore.saveActiveToProfile(fresh.name, dirty);
      profileStore.selectProfile(fresh.name);
      modStore.loadWorkspaceFromProfile(fresh);
      this.updateProfileLabel(fresh.name);
      this.updatePresetActionButtons();
      this.renderPresets(profileStore.getProfileNames());
      Toast.show(i18n.t("toast_undo_restored"), "success");
    });
  }

  // Özel Sağ Tık Menüsünü Göster
  private showPresetContextMenu(e: MouseEvent, presetName: string) {
    const existingMenu = document.getElementById("active-context-menu");
    if (existingMenu) existingMenu.remove();

    const profileData = profileStore.getProfiles().find(p => p.name === presetName);
    const isDefault = !!profileData?.isDefault;

    const menu = document.createElement("div");
    menu.id = "active-context-menu";
    menu.className = "industrial-context-menu";
    menu.style.left = `${Math.min(e.clientX + 5, window.innerWidth - 190)}px`;
    menu.style.top = `${Math.min(e.clientY, window.innerHeight - 240)}px`;

    // Dışa Aktar (RimSort / RimPy / ModsConfig.xml / TXT)
    const exportItem = this.menuItem(
      '<svg xmlns="http://www.w3.org/2000/svg" class="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" /></svg>',
      i18n.t('preset_export'),
      () => {
        menu.remove();
        void this.showExportModal(presetName);
      }
    );

    // IS-45: Mevcut pakete içe aktarma
    const importItem = this.menuItem(
      '<svg xmlns="http://www.w3.org/2000/svg" class="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-8l-4-4m0 0L8 8m4-4v12" /></svg>',
      i18n.t("menu_import_into"),
      () => {
        menu.remove();
        void this.showImportIntoProfileModal(presetName);
      }
    );

    // Çoğalt
    const duplicateItem = this.menuItem(
      '<svg xmlns="http://www.w3.org/2000/svg" class="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" /></svg>',
      i18n.t('preset_duplicate'),
      () => {
        // Çoğalt — kaynağın içeriğini birebir kopyala (eski davranış boş preset üretiyordu)
        const src = profileStore.getProfiles().find(p => p.name === presetName);
        if (!src) { menu.remove(); return; }
        const suffix = i18n.t('preset_duplicate_suffix');
        const base = `${presetName} - ${suffix}`;
        let candidate = base;
        let i = 2;
        while (profileStore.getProfileNames().includes(candidate)) {
          candidate = `${base} (${i})`;
          i++;
        }
        const created = profileStore.addProfile(
          candidate,
          [...src.active_mods],
          src.groups ? src.groups.map(g => ({ ...g, modIds: [...g.modIds] })) : [],
          src.description,
          src.dead_mods ? [...src.dead_mods] : [],
          src.health
        );
        menu.remove();
        if (!created) {
          Toast.show(i18n.t("toast_copy_failed"), "error");
          return;
        }
        // IS-45: çoğaltma sonrası yeni paket seçilir ve çalışma alanı yüklenir.
        profileStore.selectProfile(candidate);
        const fresh = profileStore.getProfiles().find(p => p.name === candidate);
        if (fresh) modStore.loadWorkspaceFromProfile(fresh);
        this.updateProfileLabel(candidate);
        this.updatePresetActionButtons();
        this.renderPresets(profileStore.getProfileNames());
        Toast.show(i18n.t('toast_preset_duplicated').replace('{name}', candidate), "success");
      }
    );

    menu.appendChild(exportItem);
    menu.appendChild(importItem);

    // IS-42: Default pakette yeniden adlandırma gizli.
    if (!isDefault) {
      const renameItem = this.menuItem(
        '<svg xmlns="http://www.w3.org/2000/svg" class="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" /></svg>',
        i18n.t('preset_rename'),
        () => {
          menu.remove();
          this.showRenamePopup(presetName);
        }
      );
      menu.appendChild(renameItem);
    }

    menu.appendChild(duplicateItem);

    // IS-43: Kayıpları Temizle — onaylı ve geri alınabilir.
    if (profileData && (profileData.health === 'has_kayip' || profileData.health === 'bozuk')) {
      const cleanItem = this.menuItem(
        '<svg xmlns="http://www.w3.org/2000/svg" class="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12" /></svg>',
        i18n.t('preset_clean_missing'),
        () => {
          menu.remove();
          void this.handleCleanMissing(presetName);
        }
      );
      menu.appendChild(cleanItem);
    }

    // IS-42: Default pakette silme gizli.
    if (!isDefault) {
      const deleteItem = this.menuItem(
        '<svg xmlns="http://www.w3.org/2000/svg" class="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" /></svg>',
        i18n.t('profile_delete_btn'),
        () => {
          menu.remove();
          this.showConfirmPopup(presetName);
        },
        true
      );
      menu.appendChild(deleteItem);
    }

    document.body.appendChild(menu);

    const closeMenu = (event: MouseEvent) => {
      if (!menu.contains(event.target as Node)) {
        menu.remove();
        document.removeEventListener("mousedown", closeMenu);
      }
    };
    setTimeout(() => document.addEventListener("mousedown", closeMenu), 10);
  }

  /** Menü öğesi: SVG sabittir, etiket kullanıcı verisi taşısa bile textContent ile yazılır. */
  private menuItem(svg: string, label: string, onClick: () => void, danger = false): HTMLElement {
    const item = document.createElement("div");
    item.className = `context-menu-item${danger ? " danger" : ""}`;
    item.innerHTML = svg;
    const span = document.createElement("span");
    span.textContent = label;
    item.appendChild(span);
    item.addEventListener("click", onClick);
    return item;
  }

  /** Dışa aktarma modalı — format seç + kaydet (plugin-dialog save + Rust yazma) */
  private async showExportModal(profileName: string) {
    const presetName = profileName;
    const profile = profileStore.getProfiles().find(p => p.name === profileName);
    if (!profile) return;

    // ModsConfig.xml formatı için mevcut versiyon/expansion bilgisini önbellekle
    try {
      const s = settingsStore.getSettings();
      if (s.rimworld_config_path) {
        this.exportConfig = await ModService.readModsConfig(s.rimworld_config_path);
      }
    } catch { /* yok say — varsayılan expansion listesi kullanılır */ }

    const modCount = (profile.active_mods || []).length;
    const overlay = document.createElement("div");
    overlay.className = "industrial-popup-overlay";
    overlay.innerHTML = `
      <div class="industrial-popup w-[480px] max-w-[calc(100vw-48px)]" role="dialog" aria-modal="true">
        <h3>${i18n.t('preset_export_title')}</h3>
        <p id="export-subtitle" class="text-[11px] font-mono text-slate-400 mb-3"></p>
        <div class="preset-modal-options">
          <label class="preset-modal-radio">
            <input type="radio" name="export-format" value="modsconfig" checked />
            <span>
              <span class="preset-radio-title">ModsConfig.xml</span>
              <span class="preset-radio-sub">${i18n.t('preset_export_modsconfig_sub')}</span>
            </span>
          </label>
          <label class="preset-modal-radio">
            <input type="radio" name="export-format" value="rimsort" />
            <span>
              <span class="preset-radio-title">RimSort (.rmod)</span>
              <span class="preset-radio-sub">${i18n.t('preset_export_rimsort_sub')}</span>
            </span>
          </label>
          <label class="preset-modal-radio">
            <input type="radio" name="export-format" value="rimpy" />
            <span>
              <span class="preset-radio-title">RimPy (.json)</span>
              <span class="preset-radio-sub">${i18n.t('preset_export_rimpy_sub')}</span>
            </span>
          </label>
          <label class="preset-modal-radio">
            <input type="radio" name="export-format" value="txt" />
            <span>
              <span class="preset-radio-title">Plain Text (.txt)</span>
              <span class="preset-radio-sub">${i18n.t('preset_export_txt_sub')}</span>
            </span>
          </label>
        </div>
        <div id="export-status" class="hidden text-xs font-mono mt-3 break-all"></div>
        <div class="industrial-popup-actions">
          <button type="button" class="btn-cancel" id="export-cancel">${i18n.t('popup_cancel')}</button>
          <button type="button" class="btn-cancel hidden" id="export-reveal">${i18n.t('export_reveal')}</button>
          <button type="button" class="btn-confirm" id="export-confirm">${i18n.t('preset_export')}</button>
        </div>
      </div>`;
    document.body.appendChild(overlay);

    const subtitle = overlay.querySelector("#export-subtitle") as HTMLElement | null;
    if (subtitle) subtitle.textContent = `${presetName} — ${modCount} ${i18n.t('consistency_mods')}`;

    const statusEl = overlay.querySelector("#export-status") as HTMLElement;
    const confirmBtn = overlay.querySelector("#export-confirm") as HTMLButtonElement;
    const revealBtn = overlay.querySelector("#export-reveal") as HTMLButtonElement;
    let exportedPath: string | null = null;

    const close = () => overlay.remove();
    const setStatus = (message: string, kind: "error" | "success") => {
      statusEl.textContent = message;
      statusEl.className = `text-xs font-mono mt-3 break-all ${kind === "error" ? "text-red-400" : "text-emerald-400"}`;
    };

    overlay.querySelector("#export-cancel")?.addEventListener("click", close);

    revealBtn.addEventListener("click", () => {
      if (!exportedPath) return;
      void revealItemInDir(exportedPath).catch((err) => {
        Toast.show(i18n.t("toast_folder_open_failed") + " " + err, "error");
      });
    });

    // IS-44: modal yazma başarılı olana kadar KAPANMAZ; hata modal içinde gösterilir.
    confirmBtn.addEventListener("click", async () => {
      if (exportedPath) {
        close();
        return;
      }
      const fmt = (overlay.querySelector('input[name="export-format"]:checked') as HTMLInputElement)?.value as ExportFormat || "txt";
      confirmBtn.disabled = true;
      const previousLabel = confirmBtn.textContent;
      confirmBtn.textContent = i18n.t("btn_writing");
      try {
        const content = buildExportContent(profile, fmt, this.exportConfig || undefined);
        const path = await save({
          defaultPath: suggestedFileName(profile.name, fmt),
          filters: [{ name: fmt.toUpperCase(), extensions: [formatExtension(fmt)] }]
        });
        if (!path) {
          // Kaydetme dialogu iptal edildi: modal ve seçili format korunur.
          confirmBtn.disabled = false;
          confirmBtn.textContent = previousLabel;
          return;
        }
        await ModService.writeTextFile(path, content);
        exportedPath = path;
        setStatus(i18n.t("export_saved") + " " + path, "success");
        revealBtn.classList.remove("hidden");
        confirmBtn.disabled = false;
        confirmBtn.textContent = i18n.t("btn_close");
        Toast.show(i18n.t('toast_preset_exported').replace('{name}', presetName), "success");
      } catch (err: any) {
        setStatus(`${i18n.t('toast_export_failed')}: ${err?.message || err}`, "error");
        confirmBtn.disabled = false;
        confirmBtn.textContent = i18n.t("btn_retry");
      }
    });
  }

  /**
   * IS-42 — Yeniden adlandırma: boş/çakışan ad reddedilir, hata alanın altında.
   * Profil adı innerHTML'e girmez; input.value ile yazılır (IS-30).
   */
  private showRenamePopup(profileName: string) {
    const overlay = document.createElement("div");
    overlay.className = "industrial-popup-overlay";
    overlay.innerHTML = `
      <div class="industrial-popup" role="dialog" aria-modal="true">
        <h3>${i18n.t('popup_rename_title')}</h3>
        <input type="text" id="rename-input" autofocus />
        <div id="rename-error" class="hidden text-[10px] font-mono text-red-400 mt-2"></div>
        <div class="industrial-popup-actions">
          <button type="button" class="btn-cancel" id="rename-cancel">${i18n.t('popup_cancel')}</button>
          <button type="button" class="btn-confirm" id="rename-confirm">${i18n.t('popup_save')}</button>
        </div>
      </div>`;
    document.body.appendChild(overlay);

    const input = overlay.querySelector("#rename-input") as HTMLInputElement;
    const errorEl = overlay.querySelector("#rename-error") as HTMLElement;
    input.value = profileName;
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);

    const showError = (message: string) => {
      errorEl.textContent = message;
      errorEl.classList.remove("hidden");
      input.focus();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        close();
      }
    };
    const close = () => {
      document.removeEventListener("keydown", onKey);
      overlay.remove();
    };
    document.addEventListener("keydown", onKey);

    overlay.querySelector("#rename-cancel")?.addEventListener("click", close);
    overlay.querySelector("#rename-confirm")?.addEventListener("click", () => {
      const val = input.value.trim();
      if (!val) {
        showError(i18n.t("toast_rename_empty"));
        return;
      }
      const normalized = val.toLocaleLowerCase("tr");
      const clash = profileStore.getProfileNames().some(n =>
        n !== profileName && n.trim().toLocaleLowerCase("tr") === normalized
      );
      if (clash) {
        showError(i18n.t("toast_rename_exists"));
        return;
      }
      if (val === profileName) {
        close();
        return;
      }
      const renamed = profileStore.renameProfile(profileName, val);
      if (!renamed) {
        showError(i18n.t("toast_rename_failed"));
        return;
      }
      close();
      if (profileStore.getSelectedName() === val) this.updateProfileLabel(val);
      this.renderPresets(profileStore.getProfileNames());
      this.updatePresetActionButtons();
      Toast.show(i18n.t("toast_renamed") + " " + val, "success");
    });
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") (overlay.querySelector("#rename-confirm") as HTMLButtonElement)?.click();
      if (e.key === "Escape") close();
    });
  }

  /** IS-42 — Silme onayı; Default paket menüde hiç görünmez. Silme sonrası sıradaki paket seçilir. */
  private showConfirmPopup(profileName: string) {
    const overlay = document.createElement("div");
    overlay.className = "industrial-popup-overlay";
    overlay.innerHTML = `
      <div class="industrial-popup" role="dialog" aria-modal="true">
        <h3>${i18n.t('popup_delete_title')}</h3>
        <p id="confirm-message" class="text-[11px] font-mono text-slate-400 mb-4"></p>
        <div class="industrial-popup-actions">
          <button type="button" class="btn-cancel" id="confirm-cancel">${i18n.t('popup_cancel')}</button>
          <button type="button" class="btn-confirm" id="confirm-yes">${i18n.t('popup_delete_yes')}</button>
        </div>
      </div>`;
    document.body.appendChild(overlay);

    const messageEl = overlay.querySelector("#confirm-message");
    if (messageEl) messageEl.textContent = i18n.t('popup_delete_confirm').replace('{name}', profileName);

    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        close();
      }
    };
    const close = () => {
      document.removeEventListener("keydown", onKey);
      overlay.remove();
    };
    document.addEventListener("keydown", onKey);
    overlay.querySelector("#confirm-cancel")?.addEventListener("click", close);
    overlay.querySelector("#confirm-yes")?.addEventListener("click", () => {
      const removed = profileStore.removeProfile(profileName);
      close();
      if (!removed) {
        Toast.show(i18n.t("toast_preset_delete_failed"), "error");
        return;
      }
      // Silinen paket seçiliyse profileStore bir sonraki/Default paketi seçer.
      const nextName = profileStore.getSelectedName() || profileStore.getDefaultName();
      const next = profileStore.getProfiles().find(p => p.name === nextName);
      if (next) {
        profileStore.selectProfile(next.name);
        modStore.loadWorkspaceFromProfile(next);
        this.updateProfileLabel(next.name);
      }
      this.updatePresetActionButtons();
      this.updateApplyButtonState();
      this.renderPresets(profileStore.getProfileNames());
      Toast.show(i18n.t("toast_preset_deleted") + " " + profileName, "info");
    });
  }

  /** Yeni preset modalı — site tarzı prompt() yerine endüstriyel modal */
  private showNewPresetModal() {
    const overlay = document.createElement("div");
    overlay.className = "industrial-popup-overlay";
    overlay.innerHTML = `
      <div class="industrial-popup preset-modal" role="dialog" aria-modal="true">
        <h3>${i18n.t('preset_modal_title')}</h3>
        <div class="preset-modal-body">
          <div class="preset-modal-field">
            <label for="preset-modal-name">${i18n.t('preset_modal_name')}</label>
            <input type="text" id="preset-modal-name" autofocus placeholder="örn: Kombo Modpack" />
          </div>
          <div class="preset-modal-field">
            <label>${i18n.t('preset_modal_source')}</label>
            <div class="preset-modal-options">
              <label class="preset-modal-radio">
                <input type="radio" name="preset-source" value="current" checked />
                <span>
                  <span class="preset-radio-title">${i18n.t('preset_modal_source_current')}</span>
                  <span class="preset-radio-sub">${i18n.t('preset_modal_source_current_sub')}</span>
                </span>
              </label>
              <label class="preset-modal-radio">
                <input type="radio" name="preset-source" value="default" />
                <span>
                  <span class="preset-radio-title">${i18n.t('preset_modal_source_default')}</span>
                  <span class="preset-radio-sub">${i18n.t('preset_modal_source_default_sub')}</span>
                </span>
              </label>
              <label class="preset-modal-radio">
                <input type="radio" name="preset-source" value="empty" />
                <span>
                  <span class="preset-radio-title">${i18n.t('preset_modal_source_empty')}</span>
                  <span class="preset-radio-sub">${i18n.t('preset_modal_source_empty_sub')}</span>
                </span>
              </label>
              <label class="preset-modal-radio">
                <input type="radio" name="preset-source" value="import" />
                <span>
                  <span class="preset-radio-title">${i18n.t('preset_modal_source_import')}</span>
                  <span class="preset-radio-sub">${i18n.t('preset_modal_source_import_sub')}</span>
                </span>
              </label>
            </div>
          </div>
          <div class="preset-modal-field" id="preset-modal-import-field" style="display:none;">
            <button type="button" class="preset-import-btn" id="preset-modal-import-btn">${i18n.t('preset_import_file_btn')}</button>
            <div class="preset-import-info" id="preset-modal-import-info"></div>
          </div>
          <div class="preset-modal-field">
            <label for="preset-modal-desc">${i18n.t('preset_modal_desc')}</label>
            <input type="text" id="preset-modal-desc" placeholder="${i18n.t('preset_modal_desc_ph')}" />
          </div>
        </div>
        <div class="industrial-popup-actions">
          <button class="btn-cancel" id="preset-modal-cancel">${i18n.t('popup_cancel')}</button>
          <button class="btn-confirm" id="preset-modal-confirm">${i18n.t('popup_create')}</button>
        </div>
      </div>`;
    document.body.appendChild(overlay);

    const nameInput = overlay.querySelector("#preset-modal-name") as HTMLInputElement;
    nameInput.focus();

    const close = () => {
      this.importState = null;
      overlay.remove();
    };
    const getSource = (): string =>
      (overlay.querySelector('input[name="preset-source"]:checked') as HTMLInputElement)?.value || "current";

    overlay.querySelector("#preset-modal-cancel")?.addEventListener("click", close);

    // İçe aktarma seçeneği seçilince dosya alanını göster
    overlay.querySelectorAll<HTMLInputElement>('input[name="preset-source"]').forEach((r) =>
      r.addEventListener("change", () => {
        const field = overlay.querySelector("#preset-modal-import-field") as HTMLElement | null;
        if (field) field.style.display = getSource() === "import" ? "block" : "none";
      })
    );

    // Dosya seç + parse + kurulu modlarla eşleştir
    overlay.querySelector("#preset-modal-import-btn")?.addEventListener("click", async () => {
      try {
        const file = await open({
          multiple: false,
          filters: [{ name: i18n.t('preset_import_filter'), extensions: ["rws", "rmod", "json", "txt", "xml"] }]
        });
        if (typeof file !== "string") return;
        const content = await ModService.readTextFile(file);
        const ext = (file.split(".").pop() || "").toLowerCase();
        const entries = parseModList(content, ext);
        if (entries.length === 0) {
          Toast.show(i18n.t('preset_import_empty'), "warning");
          return;
        }
        const { resolved, missing } = resolveImportEntries(entries, modStore.getMods());
        this.importState = { path: file, resolved, missing };
        const info = overlay.querySelector("#preset-modal-import-info") as HTMLElement | null;
        if (info) {
          // Dosya adı kullanıcı/OS kaynaklı olabilir — HTML olarak yorumlanmaz.
          info.textContent = "";
          const okSpan = document.createElement("span");
          okSpan.className = "text-emerald-400";
          okSpan.textContent = `✓ ${resolved.length} ${i18n.t('preset_import_match')}`;
          const sep = document.createElement("span");
          sep.textContent = " · ";
          const missingSpan = document.createElement("span");
          missingSpan.className = "text-rust-light";
          missingSpan.textContent = `✗ ${missing.length} ${i18n.t('preset_import_missing')}`;
          const fileSpan = document.createElement("span");
          fileSpan.className = "block text-slate-400 mt-1";
          fileSpan.textContent = file.split(/[\\/]/).pop() || file;
          info.append(okSpan, sep, missingSpan, fileSpan);
        }
      } catch (err: any) {
        Toast.show(`${i18n.t('preset_import_read_error')}: ${err?.message || err}`, "error");
      }
    });

    overlay.querySelector("#preset-modal-confirm")?.addEventListener("click", () => {
      const name = nameInput.value.trim();
      if (!name) {
        Toast.show(i18n.t('preset_modal_name_req'), "error");
        nameInput.focus();
        return;
      }
      if (profileStore.getProfileNames().some(n => n.trim().toLocaleLowerCase("tr") === name.toLocaleLowerCase("tr"))) {
        Toast.show(i18n.t('preset_modal_name_exists'), "error");
        return;
      }

      const source = getSource();
      const desc = (overlay.querySelector("#preset-modal-desc") as HTMLInputElement).value.trim();

      let mods: string[];
      let groups: ModGroup[];
      let deadMods: string[] = [];
      let health: "normal" | "has_kayip" | "bozuk" = "normal";
      let finalDesc = desc;

      if (source === "default") {
        const def = profileStore.getProfiles().find(p => p.isDefault);
        mods = def ? [...def.active_mods] : [];
        groups = def?.groups ? def.groups.map(g => ({ ...g, modIds: [...g.modIds] })) : [];
      } else if (source === "empty") {
        mods = [];
        groups = [];
      } else if (source === "import") {
        if (!this.importState) {
          Toast.show(i18n.t('preset_import_no_file'), "error");
          return;
        }
        mods = [...this.importState.resolved];
        groups = [];
        deadMods = [...this.importState.missing];
        health = deadMods.length > 0 ? "has_kayip" : "normal";
        const fname = this.importState.path.split(/[\\/]/).pop() || this.importState.path;
        finalDesc = desc || `${i18n.t('preset_import_desc')}: ${fname}`;
      } else {
        // current (varsayılan)
        mods = modStore.getActiveProfileMods();
        groups = modStore.getGroupsForProfile();
      }

      const created = profileStore.addProfile(name, mods, groups, finalDesc, deadMods, health);
      if (!created) {
        Toast.show(i18n.t('preset_modal_name_exists'), "error");
        nameInput.focus();
        return;
      }
      close();
      // IS-45: yeni paket oluşturulunca seçilir ve çalışma alanı yüklenir.
      profileStore.selectProfile(name);
      const fresh = profileStore.getProfiles().find(p => p.name === name);
      if (fresh) modStore.loadWorkspaceFromProfile(fresh);
      this.updateProfileLabel(name);
      this.updatePresetActionButtons();
      this.updateApplyButtonState();
      this.renderPresets(profileStore.getProfileNames());
      Toast.show(i18n.t('toast_preset_created').replace('{name}', name), "success");
    });
    nameInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") (overlay.querySelector("#preset-modal-confirm") as HTMLButtonElement)?.click();
      if (e.key === "Escape") close();
    });
    overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); });
  }

  /**
   * IS-29 — Tutarlılık çakışması. true = disk, false = paketteki sıra.
   * Güvenli varsayılan: Escape ve arka plan tıklaması paketteki sırayı korur.
   * Modal yalnız tarama bittikten sonra açılır (bkz. initApp).
   */
  private showConsistencyModal(profileName: string, diskMods: string[], profileMods: string[]): Promise<boolean> {
    return new Promise((resolve) => {
      const overlay = document.createElement("div");
      overlay.className = "industrial-popup-overlay";
      overlay.innerHTML = `
        <div class="industrial-popup w-[430px] max-w-[calc(100vw-48px)]" role="dialog" aria-modal="true">
          <h3>${i18n.t('consistency_title')}</h3>
          <p id="cc-desc" class="text-xs text-slate-400 leading-relaxed mb-3"></p>
          <div class="consistency-counts">
            <div class="consistency-row">
              <span class="consistency-label">${i18n.t('consistency_disk')}</span>
              <span class="consistency-value">${diskMods.length} ${i18n.t('consistency_mods')}</span>
            </div>
            <div class="consistency-row">
              <span class="consistency-label">${i18n.t('consistency_profile')}</span>
              <span class="consistency-value">${profileMods.length} ${i18n.t('consistency_mods')}</span>
            </div>
          </div>
          <p class="text-[10px] font-mono text-slate-400 mt-3 mb-0">Esc: paketteki sırayı koru</p>
          <div class="industrial-popup-actions">
            <button type="button" class="btn-cancel" id="cc-profile">${i18n.t('consistency_use_profile')}</button>
            <button type="button" class="btn-cancel" id="cc-disk">${i18n.t('consistency_use_disk')}</button>
          </div>
        </div>`;
      document.body.appendChild(overlay);

      const descEl = overlay.querySelector("#cc-desc");
      if (descEl) descEl.textContent = i18n.t('consistency_desc').replace('{name}', profileName);

      const onKey = (e: KeyboardEvent) => {
        if (e.key === "Escape") {
          e.preventDefault();
          done(false);
        }
      };
      const done = (val: boolean) => {
        document.removeEventListener("keydown", onKey);
        overlay.remove();
        resolve(val);
      };
      // Arka plan tıklaması karar SAYMAZ; yalnız iki düğme karar üretir.
      document.addEventListener("keydown", onKey);
      overlay.querySelector("#cc-profile")?.addEventListener("click", () => done(false));
      overlay.querySelector("#cc-disk")?.addEventListener("click", () => done(true));
    });
  }

  /** IS-28 — Kısayol hedefi metin alanı veya açık modal ise global kısayol çalışmaz. */
  private isShortcutSuppressed(target: EventTarget | null): boolean {
    if (document.querySelector(".industrial-popup-overlay")) return true;
    const el = target as HTMLElement | null;
    if (!el) return false;
    const tag = el.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
    if (el.isContentEditable) return true;
    return !!el.closest?.('[contenteditable="true"]');
  }

  private setupUndoRedo() {
    document.addEventListener('keydown', (e) => {
      const ctrl = e.ctrlKey || e.metaKey;
      if (!ctrl) return;
      if (this.isShortcutSuppressed(e.target)) return;

      const key = e.key.toLowerCase();
      if (key === 'z' && !e.shiftKey) {
        e.preventDefault();
        this.handleUndo();
      } else if ((key === 'z' && e.shiftKey) || key === 'y') {
        e.preventDefault();
        this.handleRedo();
      }
    });
  }

  /** Kalıcı redo yığınına push et (geçmiş limitiyle sınırlı) */
  private pushRedo(entry: HistoryEntry): void {
    const profile = profileStore.getActiveProfile();
    if (!profile) return;
    const limit = Math.max(1, profileStore.getHistoryLimit());
    const next = [...(profile.redo_history || []), entry].slice(-limit);
    profileStore.setRedoHistory(profile.name, next);
  }

  /** Kalıcı redo yığınından pop al */
  private popRedo(): HistoryEntry | undefined {
    const profile = profileStore.getActiveProfile();
    if (!profile || !profile.redo_history || profile.redo_history.length === 0) return undefined;
    const entry = profile.redo_history[profile.redo_history.length - 1];
    profileStore.setRedoHistory(profile.name, profile.redo_history.slice(0, -1));
    return entry;
  }

  private handleUndo() {
    const profile = profileStore.getActiveProfile();
    if (!profile || !profile.history || profile.history.length === 0) {
      Toast.show(i18n.t('toast_undo_empty'), "info");
      return;
    }
    
    // Son history entry'i pop et
    const lastEntry = profile.history.pop()!;
    
    // Mevcut state'i kalıcı redo yığınına push'la
    const currentEntry: HistoryEntry = {
      type: lastEntry.type,
      changed_ids: lastEntry.changed_ids,
      old_active_mods: [...(profile.active_mods || [])],
      new_active_mods: lastEntry.old_active_mods,
      timestamp: Date.now()
    };
    this.pushRedo(currentEntry);

    // Undo: eski hale dön
    const deadMods = lastEntry.old_active_mods.filter(id =>
      !modStore.getMods().some(m => m.package_id.toLowerCase() === id && !m.isDead)
    );
    
    profileStore.saveActiveToProfile(
      profile.name,
      lastEntry.old_active_mods,
      profile.groups,
      deadMods,
      deadMods.length > 0 ? "has_kayip" : "normal",
      profile.history // zaten pop ettik
    );
    modStore.loadWorkspaceFromProfile(profile);
    Toast.show(i18n.t('toast_undone'), "info");
  }

  private handleRedo() {
    const profile = profileStore.getActiveProfile();
    const redoEntry = this.popRedo();
    if (!profile || !redoEntry) {
      Toast.show(i18n.t('toast_redo_empty'), "info");
      return;
    }

    // Mevcut state'i history'ye geri push'la (undo'yu bozmamak için)
    const currentHistory = profile.history || [];
    const revertEntry: HistoryEntry = {
      type: redoEntry.type,
      changed_ids: redoEntry.changed_ids,
      old_active_mods: [...(profile.active_mods || [])],
      new_active_mods: redoEntry.new_active_mods,
      timestamp: Date.now()
    };
    const newHistory = [...currentHistory, revertEntry].slice(-100);

    // Redo: yeni hale geç
    const deadMods = redoEntry.new_active_mods.filter((id: string) =>
      !modStore.getMods().some(m => m.package_id.toLowerCase() === id && !m.isDead)
    );

    profileStore.saveActiveToProfile(
      profile.name,
      redoEntry.new_active_mods,
      profile.groups,
      deadMods,
      deadMods.length > 0 ? "has_kayip" : "normal",
      newHistory
    );
    modStore.loadWorkspaceFromProfile(profile);
    Toast.show(i18n.t('toast_redone'), "info");
  }

  /** Undo/Redo butonlarının aktif/disabled durumunu günceller */
  private updateUndoRedoButtons(): void {
    const profile = profileStore.getActiveProfile();
    const undoBtn = document.getElementById("btn-undo") as HTMLButtonElement | null;
    const redoBtn = document.getElementById("btn-redo") as HTMLButtonElement | null;
    if (undoBtn) undoBtn.disabled = !profile || !profile.history || profile.history.length === 0;
    if (redoBtn) redoBtn.disabled = !profile || !profile.redo_history || profile.redo_history.length === 0;
  }

  /**
   * Kütüphanede kurulu ve canlı olan pasif bağımlılıkları (geçişli) aktifleştirir.
   * Tek history adımı üretir; aktifleştirilen normalize kimlikleri döndürür.
   */
  private autoActivateInstalledDependencies(): string[] {
    const activeSet = new Set(modStore.getActiveProfileMods().map(normalizeModId));
    const toActivate = new Set<string>();
    const processed = new Set<string>();
    const queue: ModMetadata[] = [];

    const enqueue = (id: string) => {
      const meta = modStore.findMod(id);
      if (meta) queue.push(meta);
    };
    for (const id of activeSet) enqueue(id);

    // Geçişli tarama: yeni eklenenlerin bağımlılıkları da kuyruğa girer
    while (queue.length > 0) {
      const m = queue.shift()!;
      const mid = normalizeModId(m.package_id);
      if (!mid || processed.has(mid)) continue;
      processed.add(mid);

      for (const dep of m.dependencies || []) {
        const d = normalizeModId(dep);
        if (!d || d === mid || activeSet.has(d) || toActivate.has(d)) continue;
        const lib = modStore.findMod(d);
        if (!lib || lib.isDead) continue; // kurulu değil/ölü: eksik bağımlılık akışına bırakılır
        // isDlc olan kurulu pasif bağımlılıklar da aktifleştirilir
        toActivate.add(d);
        queue.push(lib);
      }
    }

    if (toActivate.size > 0) {
      // Yalnız aktif olmayanlar gönderilir; toggleMods tek history adımı yazar
      modStore.toggleMods([...toActivate]);
    }
    return [...toActivate];
  }

  /** Aktif modların, kütüphanede canlı kaydı olmayan bağımlılıklarını toplar. */
  private collectMissingDependencies(): MissingDep[] {
    const activeIds = modStore.getActiveProfileMods();
    const activeSet = new Set(activeIds.map(normalizeModId));
    const metas = activeIds
      .map(id => modStore.findMod(id))
      .filter((m): m is ModMetadata => !!m);

    const missingMap = new Map<string, { requiredBy: string[]; workshopId?: string; name?: string }>();
    for (const m of metas) {
      const mid = normalizeModId(m.package_id);
      if (!mid) continue;
      for (const dep of m.dependencies || []) {
        const d = normalizeModId(dep);
        if (!d || activeSet.has(d) || d === mid) continue;
        const lib = modStore.findMod(d);
        if (lib && !lib.isDead) continue; // kurulu ve canlı: autoActivate kapsamında
        const entry = missingMap.get(d) ?? { requiredBy: [] };
        const wid = m.dependency_workshop_ids?.[d] ?? m.dependency_workshop_ids?.[dep];
        const dname = m.dependency_names?.[d] ?? m.dependency_names?.[dep];
        if (!entry.workshopId && wid) entry.workshopId = wid;
        if (!entry.name && dname) entry.name = dname;
        const by = m.name || m.package_id;
        if (!entry.requiredBy.includes(by)) entry.requiredBy.push(by);
        missingMap.set(d, entry);
      }
    }

    return [...missingMap].map(([dep, entry]) => ({
      dep,
      requiredBy: entry.requiredBy,
      workshopId: entry.workshopId,
      name: entry.name
    }));
  }

  /** Aktif modları bağımlılık sırasına göre sıralar (oyunu başlatmaz) */
  private async handleSortMods(): Promise<void> {
    const activated = this.autoActivateInstalledDependencies();
    if (activated.length > 0) {
      Toast.show(i18n.t("deps_auto_activated").replace("{n}", String(activated.length)), "info");
    }

    const activeIds = modStore.getActiveProfileMods();
    if (activeIds.length === 0) {
      Toast.show(i18n.t('toast_no_active_mods'), "info");
      return;
    }
    const beforeSet = new Set(activeIds.map(id => id.toLowerCase()));
    const metas = activeIds
      .map(id => modStore.findMod(id))
      .filter((m): m is ModMetadata => !!m);
    try {
      const sorted = await ModService.sortModsRimworld(metas);

      // IS-27: Sıralama çıktısı giriş kimlik kümesiyle birebir eşleşmezse yazma.
      const afterSet = new Set(sorted.map(id => id.toLowerCase()));
      const missing = [...beforeSet].filter(id => !afterSet.has(id));
      const extra = [...afterSet].filter(id => !beforeSet.has(id));
      if (sorted.length === 0 || missing.length > 0 || extra.length > 0 || sorted.length !== activeIds.length) {
        await this.showSortMismatchDialog(missing, extra);
        return;
      }

      modStore.setActiveProfileMods(sorted);
      Toast.show(i18n.t('toast_sorted'), "success");
    } catch (err: any) {
      Toast.show(i18n.t('toast_sorted_fail'), "warning");
    }
  }

  /** Sıralama kümesi değiştiyse farkı gösterir; hiçbir şey yazılmaz. */
  private async showSortMismatchDialog(missing: string[], extra: string[]): Promise<void> {
    const lines: string[] = [];
    if (missing.length > 0) lines.push(`Eksik kimlikler: ${missing.slice(0, 10).join(", ")}${missing.length > 10 ? " …" : ""}`);
    if (extra.length > 0) lines.push(`Fazla kimlikler: ${extra.slice(0, 10).join(", ")}${extra.length > 10 ? " …" : ""}`);
    if (lines.length === 0) lines.push("Sıralama boş döndü.");
    lines.push("Sıralama yazılmadı; mevcut sıra korundu.");
    await this.showInfoDialog("SIRALAMA UYUŞMUYOR", lines);
  }

  /** Bilgi dialogu — yalnız Tamam düğmesi; Escape ve arka plan güvenli kapatır. */
  private showInfoDialog(title: string, lines: string[]): Promise<void> {
    return new Promise((resolve) => {
      const overlay = document.createElement("div");
      overlay.className = "industrial-popup-overlay";
      overlay.innerHTML = `
        <div class="industrial-popup w-[430px] max-w-[calc(100vw-48px)]" role="dialog" aria-modal="true">
          <h3 id="info-title"></h3>
          <div id="info-body" class="text-xs text-slate-400 leading-relaxed space-y-1"></div>
          <div class="industrial-popup-actions">
            <button type="button" class="btn-confirm" id="info-ok">Tamam</button>
          </div>
        </div>`;
      document.body.appendChild(overlay);

      const titleEl = overlay.querySelector("#info-title");
      if (titleEl) titleEl.textContent = title;
      const bodyEl = overlay.querySelector("#info-body");
      if (bodyEl) {
        for (const line of lines) {
          const p = document.createElement("p");
          p.className = "m-0 break-words";
          p.textContent = line;
          bodyEl.appendChild(p);
        }
      }

      const done = () => {
        document.removeEventListener("keydown", onKey);
        overlay.remove();
        resolve();
      };
      const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") done(); };
      document.addEventListener("keydown", onKey);
      overlay.querySelector("#info-ok")?.addEventListener("click", done);
      overlay.addEventListener("click", (e) => { if (e.target === overlay) done(); });
      (overlay.querySelector("#info-ok") as HTMLButtonElement | null)?.focus();
    });
  }

  /** Aktif modları SteamCMD ile günceller */
  private async handleUpdateMods(): Promise<void> {
    const activeIds = modStore.getActiveProfileMods();
    if (activeIds.length === 0) {
      Toast.show(i18n.t('toast_no_active_mods'), "info");
      return;
    }
    try {
      await ModService.updateMods(activeIds);
      Toast.show(i18n.t('toast_batch_updated').replace('{n}', String(activeIds.length)), "success");
    } catch (err: any) {
      Toast.show(err.toString(), "error");
    }
  }

  /** Aktif mod sıralamasının bağımlılık geçerliliğini kontrol eder */
  private async handleValidateSorting(): Promise<void> {
    const activated = this.autoActivateInstalledDependencies();
    if (activated.length > 0) {
      Toast.show(i18n.t("deps_auto_activated").replace("{n}", String(activated.length)), "info");
      // Yeni eklenenler listenin sonuna geldiği için sıra ihlali çıkmasın: otomatik sırala
      await this.handleSortMods();
    }

    const activeIds = modStore.getActiveProfileMods();
    if (activeIds.length === 0) {
      Toast.show(i18n.t('toast_no_active_mods'), "info");
      return;
    }

    const metas = activeIds
      .map(id => modStore.findMod(id))
      .filter((m): m is ModMetadata => !!m);
    const activeSet = new Set(activeIds.map(normalizeModId));
    const index = new Map<string, number>();
    activeIds.forEach((id, i) => index.set(normalizeModId(id), i));

    // Eksik bağımlılıklar — yalnız aktif modların bildirdiği, kütüphanede canlı olmayanlar
    const missing = this.collectMissingDependencies();

    // Sıra ihlalleri — yalnız aktif modlar arasında
    const orderIssues: OrderIssue[] = [];
    const seenIssue = new Set<string>();
    const pushIssue = (m: ModMetadata, beforeId: string, reason: OrderIssue["reason"]) => {
      const mid = normalizeModId(m.package_id);
      const key = `${mid}|${beforeId}|${reason}`;
      if (seenIssue.has(key)) return;
      seenIssue.add(key);
      orderIssues.push({
        mod: m.name || m.package_id,
        before: modStore.findMod(beforeId)?.name || beforeId,
        reason
      });
    };
    for (const m of metas) {
      const mid = normalizeModId(m.package_id);
      const mi = index.get(mid);
      if (mi === undefined) continue;

      for (const dep of m.dependencies || []) {
        const d = normalizeModId(dep);
        if (!d || d === mid || !activeSet.has(d)) continue;
        const di = index.get(d);
        if (di !== undefined && di >= mi) pushIssue(m, d, "dependency");
      }
      for (const after of m.load_after || []) {
        const a = normalizeModId(after);
        if (!a || a === mid || !activeSet.has(a)) continue;
        const ai = index.get(a);
        if (ai !== undefined && ai >= mi) pushIssue(m, a, "loadAfter");
      }
      for (const before of m.load_before || []) {
        const b = normalizeModId(before);
        if (!b || b === mid || !activeSet.has(b)) continue;
        const bi = index.get(b);
        if (bi !== undefined && bi <= mi) pushIssue(m, b, "loadBefore");
      }
    }

    // Döngü tespiti — yalnız aktif modlar; dep→mod, loadAfter→mod, mod→loadBefore
    const graph = new Map<string, Set<string>>();
    const addEdge = (from: string, to: string) => {
      if (!from || !to || from === to) return;
      if (!graph.has(from)) graph.set(from, new Set());
      graph.get(from)!.add(to);
    };
    for (const m of metas) {
      const mid = normalizeModId(m.package_id);
      if (!mid) continue;
      for (const dep of m.dependencies || []) addEdge(normalizeModId(dep), mid);
      for (const after of m.load_after || []) addEdge(normalizeModId(after), mid);
      for (const before of m.load_before || []) addEdge(mid, normalizeModId(before));
    }

    const colors = new Map<string, 0 | 1 | 2>();
    const stack: string[] = [];
    let cyclePath: string[] = [];
    const visit = (node: string): boolean => {
      colors.set(node, 1);
      stack.push(node);
      for (const next of graph.get(node) || []) {
        if (!activeSet.has(next)) continue;
        const c = colors.get(next) ?? 0;
        if (c === 0) {
          if (visit(next)) return true;
        } else if (c === 1) {
          const start = stack.indexOf(next);
          cyclePath = [...stack.slice(start), next];
          return true;
        }
      }
      stack.pop();
      colors.set(node, 2);
      return false;
    };
    for (const id of activeIds.map(normalizeModId)) {
      if ((colors.get(id) ?? 0) === 0 && visit(id)) break;
    }

    if (missing.length > 0) {
      await this.showMissingDepsDialog(missing);
      return;
    }
    if (cyclePath.length > 0) {
      const path = cyclePath.map(id => modStore.findMod(id)?.name || id);
      await this.showValidationErrorDialog("validate_cycle_title", [
        path.join(" → "),
        i18n.t("validate_cycle_desc")
      ]);
      return;
    }
    if (orderIssues.length > 0) {
      await this.showOrderIssuesDialog(orderIssues);
      return;
    }
    Toast.show(i18n.t("toast_validated"), "success");
  }

  /** Eksik bağımlılıklar: kütüphanede olan aktifleştirilir, olmayan indirilir. */
  private showMissingDepsDialog(missing: MissingDep[]): Promise<void> {
    return new Promise((resolve) => {
      const overlay = document.createElement("div");
      overlay.className = "industrial-popup-overlay";
      overlay.innerHTML = `
        <div class="industrial-popup w-[520px] max-w-[calc(100vw-48px)]" role="dialog" aria-modal="true">
          <h3 id="vd-missing-title"></h3>
          <p id="vd-missing-desc" class="text-xs text-slate-400 leading-relaxed mb-3"></p>
          <div id="vd-missing-list" class="space-y-2 max-h-[50vh] overflow-y-auto"></div>
          <div class="industrial-popup-actions">
            <button type="button" class="btn-cancel" id="vd-missing-close"></button>
            <button type="button" class="btn-confirm" id="vd-missing-recheck"></button>
          </div>
        </div>`;
      document.body.appendChild(overlay);

      (overlay.querySelector("#vd-missing-title") as HTMLElement).textContent = i18n.t("validate_missing_title");
      (overlay.querySelector("#vd-missing-desc") as HTMLElement).textContent =
        i18n.t("validate_missing_desc").replace("{n}", String(missing.length));
      const closeBtn = overlay.querySelector("#vd-missing-close") as HTMLButtonElement;
      const recheckBtn = overlay.querySelector("#vd-missing-recheck") as HTMLButtonElement;
      closeBtn.textContent = i18n.t("validate_close");
      recheckBtn.textContent = i18n.t("validate_recheck");

      const list = overlay.querySelector("#vd-missing-list") as HTMLElement;
      let firstAction: HTMLButtonElement | null = null;

      for (const item of missing) {
        const row = document.createElement("div");
        row.className = "flex items-start justify-between gap-3 border border-slate-800 rounded-sm p-2";

        const info = document.createElement("div");
        info.className = "min-w-0";
        const code = document.createElement("code");
        code.className = "text-xs font-mono text-slate-200 break-all";
        code.textContent = item.dep;
        const by = document.createElement("div");
        by.className = "text-[10px] text-slate-500 mt-0.5 break-words";
        by.textContent = item.requiredBy.join(", ");
        info.append(code, by);
        row.appendChild(info);

        const action = document.createElement("div");
        action.className = "industrial-popup-actions shrink-0";
        action.style.marginTop = "0";

        const libMod = modStore.findMod(item.dep);
        if (libMod && !libMod.isDead) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "btn-confirm";
          btn.textContent = i18n.t("validate_activate");
          btn.addEventListener("click", () => {
            modStore.toggleMod(item.dep);
            btn.disabled = true;
            btn.textContent = i18n.t("validate_activated");
            Toast.show(i18n.t("validate_activated"), "info");
          });
          action.appendChild(btn);
          if (!firstAction) firstAction = btn;
        } else if (isDlcModId(item.dep)) {
          const dlc = document.createElement("span");
          dlc.className = "text-[10px] font-mono text-slate-500 tracking-wide";
          dlc.textContent = i18n.t("validate_dlc");
          action.appendChild(dlc);
        } else {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "btn-confirm";
          btn.textContent = i18n.t("validate_download");
          btn.addEventListener("click", async () => {
            if (btn.disabled) return;
            btn.disabled = true;
            btn.textContent = i18n.t("validate_downloading");

            let wid = item.workshopId;
            if (!wid) {
              try {
                const resolvePackageId = item.name ? "" : item.dep;
                wid = await ModService.workshopResolve(resolvePackageId, item.name || item.dep);
              } catch {
                Toast.show(i18n.t("validate_resolve_failed"), "error");
                void windowManager.open("steamcmd");
                btn.disabled = false;
                btn.textContent = i18n.t("validate_download");
                return;
              }
            }

            try {
              await ModService.downloadMod(wid);
              await this.refreshLibraryQuiet();
              const found = modStore.findMod(item.dep);
              if (found && !found.isDead) {
                modStore.toggleMod(item.dep);
                btn.textContent = i18n.t("validate_activated");
                Toast.show(i18n.t("validate_installed_activated"), "success");
              } else {
                btn.disabled = false;
                btn.textContent = i18n.t("validate_download");
                Toast.show(i18n.t("validate_installed_not_found"), "warning");
              }
            } catch (err) {
              btn.disabled = false;
              btn.textContent = i18n.t("validate_download");
              Toast.show(String(err), "error");
            }
          });
          action.appendChild(btn);
          if (!firstAction) firstAction = btn;
        }

        row.appendChild(action);
        list.appendChild(row);
      }

      const done = () => {
        document.removeEventListener("keydown", onKey);
        overlay.remove();
        resolve();
      };
      const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") done(); };
      document.addEventListener("keydown", onKey);
      closeBtn.addEventListener("click", done);
      recheckBtn.addEventListener("click", () => {
        done();
        void this.handleValidateSorting();
      });
      overlay.addEventListener("click", (e) => { if (e.target === overlay) done(); });
      (firstAction ?? closeBtn).focus();
    });
  }

  /** Tek TAMAM düğmeli hata dialogu (döngü vb.). */
  private showValidationErrorDialog(titleKey: string, lines: string[]): Promise<void> {
    return new Promise((resolve) => {
      const overlay = document.createElement("div");
      overlay.className = "industrial-popup-overlay";
      overlay.innerHTML = `
        <div class="industrial-popup w-[430px] max-w-[calc(100vw-48px)]" role="dialog" aria-modal="true">
          <h3 id="vd-error-title"></h3>
          <div id="vd-error-body" class="text-xs text-slate-400 leading-relaxed space-y-1"></div>
          <div class="industrial-popup-actions">
            <button type="button" class="btn-confirm" id="vd-error-ok">TAMAM</button>
          </div>
        </div>`;
      document.body.appendChild(overlay);

      (overlay.querySelector("#vd-error-title") as HTMLElement).textContent = i18n.t(titleKey);
      const body = overlay.querySelector("#vd-error-body") as HTMLElement;
      for (const line of lines) {
        const p = document.createElement("p");
        p.className = "m-0 break-words";
        p.textContent = line;
        body.appendChild(p);
      }

      const okBtn = overlay.querySelector("#vd-error-ok") as HTMLButtonElement;
      const done = () => {
        document.removeEventListener("keydown", onKey);
        overlay.remove();
        resolve();
      };
      const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") done(); };
      document.addEventListener("keydown", onKey);
      okBtn.addEventListener("click", done);
      overlay.addEventListener("click", (e) => { if (e.target === overlay) done(); });
      okBtn.focus();
    });
  }

  /** Sıra ihlalleri: SIRALA düğmesi mevcut sıralama akışını çalıştırır. */
  private showOrderIssuesDialog(issues: OrderIssue[]): Promise<void> {
    return new Promise((resolve) => {
      const overlay = document.createElement("div");
      overlay.className = "industrial-popup-overlay";
      overlay.innerHTML = `
        <div class="industrial-popup w-[520px] max-w-[calc(100vw-48px)]" role="dialog" aria-modal="true">
          <h3 id="vd-order-title"></h3>
          <p id="vd-order-desc" class="text-xs text-slate-400 leading-relaxed mb-3"></p>
          <div id="vd-order-list" class="text-xs text-slate-400 leading-relaxed space-y-1 max-h-[50vh] overflow-y-auto"></div>
          <div class="industrial-popup-actions">
            <button type="button" class="btn-cancel" id="vd-order-close"></button>
            <button type="button" class="btn-confirm" id="vd-order-sort"></button>
          </div>
        </div>`;
      document.body.appendChild(overlay);

      (overlay.querySelector("#vd-order-title") as HTMLElement).textContent = i18n.t("validate_order_title");
      (overlay.querySelector("#vd-order-desc") as HTMLElement).textContent =
        i18n.t("validate_order_desc").replace("{n}", String(issues.length));
      const closeBtn = overlay.querySelector("#vd-order-close") as HTMLButtonElement;
      const sortBtn = overlay.querySelector("#vd-order-sort") as HTMLButtonElement;
      closeBtn.textContent = i18n.t("validate_close");
      sortBtn.textContent = i18n.t("validate_sort_fix");

      const list = overlay.querySelector("#vd-order-list") as HTMLElement;
      for (const issue of issues) {
        const reasonKey = issue.reason === "dependency"
          ? "validate_order_dependency"
          : issue.reason === "loadAfter"
            ? "validate_order_load_after"
            : "validate_order_load_before";
        const p = document.createElement("p");
        p.className = "m-0 break-words";
        p.textContent = i18n.t(reasonKey)
          .replace("{mod}", issue.mod)
          .replace("{before}", issue.before);
        list.appendChild(p);
      }

      const done = () => {
        document.removeEventListener("keydown", onKey);
        overlay.remove();
        resolve();
      };
      const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") done(); };
      document.addEventListener("keydown", onKey);
      closeBtn.addEventListener("click", done);
      sortBtn.addEventListener("click", () => {
        done();
        void this.handleSortMods();
      });
      overlay.addEventListener("click", (e) => { if (e.target === overlay) done(); });
      sortBtn.focus();
    });
  }

  private setupDefaultRefreshButton() {
    const profileLabel = document.getElementById("active-profile-label");
    if (!profileLabel) return;
    
    // Profil label'ına tıklanabilir yenileme işlevi ekle (sadece Default'ta)
    profileLabel.style.cursor = 'pointer';
    profileLabel.title = i18n.t("profile_refresh_title");
    profileLabel.addEventListener('dblclick', async () => {
      const settings = settingsStore.getSettings();
      if (!settings.rimworld_config_path) return;
      
      const activeProfile = profileStore.getActiveProfile();
      if (!activeProfile?.isDefault) {
        Toast.show(i18n.t("toast_default_only"), "info");
        return;
      }
      
      try {
        const config = await ModService.readModsConfig(settings.rimworld_config_path);
        const diskMods = config.active_mods.map(m => m.toLowerCase());
        activeProfile.active_mods = diskMods;
        modStore.loadWorkspaceFromProfile(activeProfile);
        profileStore.saveActiveToProfile(activeProfile.name, diskMods);
        Toast.show(i18n.t("toast_default_refreshed"), "success");
      } catch (err) {
        Toast.show(i18n.t("toast_config_read_failed") + " " + err, "error");
      }
    });
  }

  private async setupUIListeners() {
    // İç scroll'lar dahil her kaydırmada preset hover etiketi gizlenir
    window.addEventListener("scroll", () => this.hidePresetHoverLabel(), true);

    const btnSaveConfig = document.getElementById("btn-save-config");
    const btnSaveMain = document.getElementById("btn-save-main");
    const btnOpenSteamcmd = document.getElementById("btn-open-steamcmd");
    const btnOpenSettings = document.getElementById("btn-open-settings");
    const btnLaunchGame = document.getElementById("btn-launch-game");
    const btnAddPreset = document.getElementById("btn-add-preset");

    const btnWindowMin = document.getElementById("btn-window-min");
    const btnWindowMax = document.getElementById("btn-window-max");
    const btnWindowClose = document.getElementById("btn-window-close");
    const appWindow = getCurrentWindow();

    // Undo/Redo setup
    this.setupUndoRedo();

    // Default yenileme butonu
    this.setupDefaultRefreshButton();

    // Komut çubuğu menüleri (IS-24 Kaydet ▾, IS-25 ⋮)
    this.setupCommandMenus();

    // Komut merkezi araç butonları (undo/redo/sort/update/validate)
    document.getElementById("btn-undo")?.addEventListener("click", () => this.handleUndo());
    document.getElementById("btn-redo")?.addEventListener("click", () => this.handleRedo());
    document.getElementById("btn-sort")?.addEventListener("click", () => this.handleSortMods());
    document.getElementById("btn-update")?.addEventListener("click", () => this.handleUpdateMods());
    document.getElementById("btn-validate")?.addEventListener("click", () => this.handleValidateSorting());
    this.updateUndoRedoButtons();

    // UYGULA — tek kaydet düğmesinin varsayılan eylemi (IS-24)
    if (btnSaveMain) {
      btnSaveMain.addEventListener("click", () => {
        void this.handleApplyToGame();
      });
    }
    if (btnSaveConfig) {
      btnSaveConfig.addEventListener("click", () => {
        void this.handleApplyToGame();
      });
    }

    // Kaydet menüsündeki paket satırları — sadece Default dışındaki aktif profilde görünür
    const btnSavePreset = document.getElementById("btn-save-preset");
    const btnSaveApplyPreset = document.getElementById("btn-save-apply-preset");
    if (btnSavePreset) {
      btnSavePreset.addEventListener("click", () => this.handleSavePreset());
    }
    if (btnSaveApplyPreset) {
      btnSaveApplyPreset.addEventListener("click", () => { void this.handleSaveAndApplyPreset(); });
    }

    if (btnOpenSteamcmd) {
      btnOpenSteamcmd.addEventListener("click", () => {
        console.log("[SteamCMD] butona tiklandi");
        windowManager.open("steamcmd");
      });
    }

    if (btnOpenSettings) {
      btnOpenSettings.addEventListener("click", () => {
        console.log("[Ayarlar] butona tiklandi");
        windowManager.open("settings");
      });
    }

    // BAŞLAT butonu yeni mantık
    if (btnLaunchGame) {
      btnLaunchGame.addEventListener("click", async () => {
        console.log("Oyun baslatiliyor...");
        // 0. Bağımlılık ön kontrolü: kurulu pasif bağımlılıkları aktifleştir
        const activated = this.autoActivateInstalledDependencies();
        if (activated.length > 0) {
          Toast.show(i18n.t("deps_auto_activated").replace("{n}", String(activated.length)), "info");
          await this.handleSortMods();
        }

        const missing = this.collectMissingDependencies();
        if (missing.length > 0) {
          await this.showMissingDepsDialog(missing);
          return; // eksik bağımlılık varken oyunu başlatma
        }

        // 1. Workspace'i ModsConfig.xml'e yaz + Default'a işle
        const saved = await this.handleApplyToGame();
        if (!saved) return;

        // Oyun açılışında config'i sıfırlarsa watchdog'un listeyi silmesini engelle.
        this.launchGuardUntil = Date.now() + 20000;

        // 2. Oyunu başlat
        const settings = settingsStore.getSettings();
        if (settings.rimworld_exe_path) {
          try {
            await ModService.launchGame(settings.rimworld_exe_path);
          } catch (err) {
            console.error("Oyun baslatilamadi:", err);
            Toast.show(i18n.t("toast_launch_failed") + " " + err, "error");
          }
        } else {
          Toast.show(i18n.t("toast_exe_path_missing"), "error");
        }
      });
    }

    if (btnAddPreset) {
      btnAddPreset.addEventListener("click", () => this.showNewPresetModal());
    }

    if (btnWindowMin) {
      btnWindowMin.addEventListener("click", () => appWindow.minimize());
    }
    if (btnWindowMax) {
      btnWindowMax.addEventListener("click", () => appWindow.toggleMaximize());
    }
    if (btnWindowClose) {
      btnWindowClose.addEventListener("click", () => { void this.requestClose(appWindow); });
    }

    // IS-26: kirli çalışmada pencere kapatma onaya bağlanır.
    // Sınır: Tauri `onCloseRequested` bu pencerede kullanılabiliyor; OS oturum
    // kapatma (system shutdown) ayrı bir olaydır ve burada yakalanmaz.
    appWindow.onCloseRequested((event) => {
      if (this.closing) return;
      const active = profileStore.getActiveProfile();
      if (!active || this.isWorkspaceSynced(active)) return; // temiz: normal kapanış
      event.preventDefault();
      void this.requestClose(appWindow);
    }).catch((err) => {
      console.warn("[main.ts] onCloseRequested baglanamadi:", err);
    });

    this.updateApplyButtonState();
    this.updatePresetActionButtons();
  }

  /** IS-24 / IS-25 — Kaydet ▾ ve ⋮ menülerinin aç/kapa davranışı. */
  private setupCommandMenus(): void {
    const saveToggle = document.getElementById("btn-save-menu-toggle");
    const saveMenu = document.getElementById("save-menu");
    const moreToggle = document.getElementById("btn-command-more");
    const moreMenu = document.getElementById("command-more-menu");

    const setOpen = (menu: HTMLElement | null, toggle: HTMLElement | null, open: boolean) => {
      if (!menu || !toggle) return;
      menu.classList.toggle("hidden", !open);
      toggle.setAttribute("aria-expanded", open ? "true" : "false");
    };
    const closeAll = () => {
      setOpen(saveMenu, saveToggle, false);
      setOpen(moreMenu, moreToggle, false);
    };

    saveToggle?.addEventListener("click", (e) => {
      e.stopPropagation();
      const willOpen = !!saveMenu?.classList.contains("hidden");
      closeAll();
      setOpen(saveMenu, saveToggle, willOpen);
    });
    moreToggle?.addEventListener("click", (e) => {
      e.stopPropagation();
      const willOpen = !!moreMenu?.classList.contains("hidden");
      closeAll();
      setOpen(moreMenu, moreToggle, willOpen);
    });
    saveMenu?.addEventListener("click", (e) => {
      if ((e.target as HTMLElement).closest("button")) setOpen(saveMenu, saveToggle, false);
    });
    moreMenu?.addEventListener("click", (e) => {
      if ((e.target as HTMLElement).closest("button")) setOpen(moreMenu, moreToggle, false);
    });

    document.addEventListener("click", closeAll);
    document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeAll(); });
  }

  // ============================================================
  // IS-26 — KİRLİ ÇALIŞMADA KAPATMA / KAYDETME ONAYLARI
  // ============================================================

  /** Kapatma isteği — temizse doğrudan kapatır, kirliyse üç seçenekli dialog açar. */
  private async requestClose(appWindow: ReturnType<typeof getCurrentWindow>): Promise<void> {
    if (this.closing) return;
    const active = profileStore.getActiveProfile();
    if (!active || this.isWorkspaceSynced(active)) {
      this.closing = true;
      await appWindow.close();
      return;
    }

    const decision = await this.showCloseConfirmDialog(active);
    if (decision === "cancel") return;
    if (decision === "save" && !this.saveWorkspaceToActiveProfile(active)) return;
    this.closing = true;
    await appWindow.close();
  }

  /** Çalışan SteamCMD indirme sayısı — SteamCMD penceresi sayaç yazmıyorsa 0. */
  private getRunningDownloadCount(): number {
    const parseCount = (value: unknown): number => {
      const n = typeof value === "number" ? value : parseInt(String(value ?? ""), 10);
      return Number.isFinite(n) && n > 0 ? n : 0;
    };
    const stored = parseCount(localStorage.getItem("scmd_active_downloads"));
    const runtime = parseCount((window as unknown as Record<string, unknown>).__scmdActiveDownloads);
    return Math.max(stored, runtime);
  }

  private showCloseConfirmDialog(active: ModProfile): Promise<"save" | "discard" | "cancel"> {
    return new Promise((resolve) => {
      const overlay = document.createElement("div");
      overlay.className = "industrial-popup-overlay";
      overlay.innerHTML = `
        <div class="industrial-popup w-[430px] max-w-[calc(100vw-48px)]" role="dialog" aria-modal="true">
          <h3>${i18n.t('popup_unsaved_title')}</h3>
          <p id="close-desc" class="text-xs text-slate-400 leading-relaxed mb-2"></p>
          <p id="close-downloads" class="hidden text-[11px] font-mono text-rust-light mb-2"></p>
          <p class="text-[10px] font-mono text-slate-400 mb-0">${i18n.t('popup_esc_cancel')}</p>
          <div class="industrial-popup-actions">
            <button type="button" class="btn-confirm" id="close-save">${i18n.t('btn_save_exit')}</button>
            <button type="button" class="btn-cancel" id="close-discard">${i18n.t('btn_discard_exit')}</button>
            <button type="button" class="btn-cancel" id="close-cancel">${i18n.t('btn_cancel')}</button>
          </div>
        </div>`;
      document.body.appendChild(overlay);

      const descEl = overlay.querySelector("#close-desc");
      if (descEl) {
        descEl.textContent = i18n.t("popup_unsaved_exit_desc").replace("{name}", active.name);
      }
      const running = this.getRunningDownloadCount();
      const downloadsEl = overlay.querySelector("#close-downloads");
      if (downloadsEl && running > 0) {
        downloadsEl.textContent = i18n.t("popup_download_warning").replace("{n}", String(running));
        downloadsEl.classList.remove("hidden");
      }

      const done = (value: "save" | "discard" | "cancel") => {
        document.removeEventListener("keydown", onKey);
        overlay.remove();
        resolve(value);
      };
      const onKey = (e: KeyboardEvent) => {
        if (e.key === "Escape") {
          e.preventDefault();
          done("cancel");
        }
      };
      document.addEventListener("keydown", onKey);
      overlay.querySelector("#close-save")?.addEventListener("click", () => done("save"));
      overlay.querySelector("#close-discard")?.addEventListener("click", () => done("discard"));
      overlay.querySelector("#close-cancel")?.addEventListener("click", () => done("cancel"));
      overlay.addEventListener("click", (e) => { if (e.target === overlay) done("cancel"); });
      // Güvenli varsayılan: Vazgeç odakta.
      (overlay.querySelector("#close-cancel") as HTMLButtonElement | null)?.focus();
    });
  }

  /** IS-41 — Paket geçişinde kaydedilmemiş çalışma için üç seçenekli dialog. */
  private showUnsavedSwitchDialog(active: ModProfile, targetName: string): Promise<"save" | "discard" | "cancel"> {
    return new Promise((resolve) => {
      const overlay = document.createElement("div");
      overlay.className = "industrial-popup-overlay";
      overlay.innerHTML = `
        <div class="industrial-popup w-[430px] max-w-[calc(100vw-48px)]" role="dialog" aria-modal="true">
          <h3>${i18n.t('popup_unsaved_title')}</h3>
          <p id="switch-desc" class="text-xs text-slate-400 leading-relaxed mb-2"></p>
          <p class="text-[10px] font-mono text-slate-400 mb-0">${i18n.t('popup_esc_cancel')}</p>
          <div class="industrial-popup-actions">
            <button type="button" class="btn-confirm" id="switch-save">${i18n.t('btn_save_switch')}</button>
            <button type="button" class="btn-cancel" id="switch-discard">${i18n.t('btn_discard_switch')}</button>
            <button type="button" class="btn-cancel" id="switch-cancel">${i18n.t('btn_cancel')}</button>
          </div>
        </div>`;
      document.body.appendChild(overlay);

      const descEl = overlay.querySelector("#switch-desc");
      if (descEl) {
        descEl.textContent = i18n.t("popup_unsaved_switch_desc").replace("{name}", active.name).replace("{target}", targetName);
      }

      const done = (value: "save" | "discard" | "cancel") => {
        document.removeEventListener("keydown", onKey);
        overlay.remove();
        resolve(value);
      };
      const onKey = (e: KeyboardEvent) => {
        if (e.key === "Escape") {
          e.preventDefault();
          done("cancel");
        }
      };
      document.addEventListener("keydown", onKey);
      overlay.querySelector("#switch-save")?.addEventListener("click", () => done("save"));
      overlay.querySelector("#switch-discard")?.addEventListener("click", () => done("discard"));
      overlay.querySelector("#switch-cancel")?.addEventListener("click", () => done("cancel"));
      overlay.addEventListener("click", (e) => { if (e.target === overlay) done("cancel"); });
      // Varsayılan: kaydedilebilir paket varsa "Kaydet ve geç".
      (overlay.querySelector("#switch-save") as HTMLButtonElement | null)?.focus();
    });
  }

  /** IS-41 — "Geç ve kaybet" bildirimi: "Geri al" eski çalışmayı döndürür. */
  private showUndoToast(message: string, onUndo: () => void): void {
    let container = document.getElementById("toast-container");
    if (!container) {
      container = document.createElement("div");
      container.id = "toast-container";
      container.className = "fixed bottom-8 right-8 flex flex-col space-y-3 z-[1100]";
      document.body.appendChild(container);
    }
    const toast = document.createElement("div");
    toast.className = "relative flex items-center space-x-3 p-4 rounded-lg shadow-lg text-white text-sm bg-blue-600 border-blue-700";
    toast.setAttribute("role", "status");

    const text = document.createElement("span");
    text.className = "font-medium flex-1 min-w-0 break-words";
    text.textContent = message;

    const undo = document.createElement("button");
    undo.type = "button";
    undo.className = "shrink-0 text-xs font-semibold underline text-white/90 hover:text-white focus:outline-none focus:ring-2 focus:ring-white/50 rounded-sm";
    undo.textContent = i18n.t("toast_undo_button");
    undo.addEventListener("click", () => {
      toast.remove();
      onUndo();
    });

    const close = document.createElement("button");
    close.type = "button";
    close.className = "shrink-0 p-1 -mr-1 leading-none text-base text-white/70 hover:text-white focus:outline-none focus:ring-2 focus:ring-white/50 rounded-sm";
    close.setAttribute("aria-label", i18n.t("toast_close_aria"));
    close.textContent = "×";
    close.addEventListener("click", () => toast.remove());

    toast.append(text, undo, close);
    container.appendChild(toast);
    setTimeout(() => { if (toast.isConnected) toast.remove(); }, 8000);
  }

  /**
   * IS-43 — "Kayıpları Temizle": onay + etkilenen liste + undo.
   * Undo hem kalıcı geçmişe (Ctrl+Z) hem de bildirimdeki "Geri al" düğmesine bağlanır.
   */
  private async handleCleanMissing(presetName: string): Promise<void> {
    const profile = profileStore.getProfiles().find(p => p.name === presetName);
    if (!profile) return;

    const deadSet = new Set((profile.dead_mods || []).map(id => id.toLowerCase()));
    const affected = (profile.active_mods || []).filter(id => deadSet.has(id.toLowerCase()));
    if (affected.length === 0) {
      Toast.show(i18n.t("toast_nothing_to_clean"), "info");
      return;
    }

    const confirmed = await this.showCleanMissingDialog(presetName, affected);
    if (!confirmed) return;

    const beforeMods = [...(profile.active_mods || [])];
    const beforeDead = [...(profile.dead_mods || [])];
    const beforeHealth = profile.health;

    profileStore.saveActiveToProfile(profile.name, beforeMods);
    profileStore.cleanMissing(profile.name);

    const cleaned = profileStore.getProfiles().find(p => p.name === presetName);
    const afterMods = [...(cleaned?.active_mods || [])];
    profileStore.recordSnapshot(profile.name, 'apply', afterMods);

    if (profileStore.getSelectedName() === presetName && cleaned) {
      modStore.loadWorkspaceFromProfile(cleaned);
      this.updateApplyButtonState();
    }
    this.renderPresets(profileStore.getProfileNames());

    this.showUndoToast(i18n.t("toast_clean_count").replace("{n}", String(affected.length)), () => {
      const current = profileStore.getProfiles().find(p => p.name === presetName);
      if (!current) return;
      const history = [...(current.history || [])];
      // Bu temizlik adımını geçmişten çıkar ki Ctrl+Z aynı adımı tekrar uygulamasın.
      if (history.length > 0) history.pop();
      profileStore.saveActiveToProfile(
        presetName,
        beforeMods,
        undefined,
        beforeDead,
        beforeHealth || "normal",
        history
      );
      if (profileStore.getSelectedName() === presetName) {
        const restored = profileStore.getProfiles().find(p => p.name === presetName);
        if (restored) modStore.loadWorkspaceFromProfile(restored);
        this.updateApplyButtonState();
      }
      this.renderPresets(profileStore.getProfileNames());
      Toast.show(i18n.t("toast_clean_undone"), "success");
    });
  }

  private showCleanMissingDialog(presetName: string, affected: string[]): Promise<boolean> {
    return new Promise((resolve) => {
      const overlay = document.createElement("div");
      overlay.className = "industrial-popup-overlay";
      overlay.innerHTML = `
        <div class="industrial-popup w-[430px] max-w-[calc(100vw-48px)]" role="dialog" aria-modal="true">
          <h3>${i18n.t('clean_missing_title')}</h3>
          <p id="clean-count" class="text-xs text-slate-400 leading-relaxed mb-2"></p>
          <ul id="clean-list" class="text-[11px] font-mono text-slate-400 mb-2 pl-4 list-disc"></ul>
          <p class="text-[10px] font-mono text-slate-400 mb-0">${i18n.t('clean_missing_undo_note')}</p>
          <div class="industrial-popup-actions">
            <button type="button" class="btn-cancel" id="clean-cancel">${i18n.t('btn_cancel')}</button>
            <button type="button" class="btn-confirm" id="clean-confirm">${i18n.t('btn_clean')}</button>
          </div>
        </div>`;
      document.body.appendChild(overlay);

      const countEl = overlay.querySelector("#clean-count");
      if (countEl) {
        countEl.textContent = i18n.t("clean_missing_desc").replace("{name}", presetName).replace("{n}", String(affected.length));
      }
      const listEl = overlay.querySelector("#clean-list");
      if (listEl) {
        for (const id of affected.slice(0, 5)) {
          const li = document.createElement("li");
          li.textContent = id;
          listEl.appendChild(li);
        }
        if (affected.length > 5) {
          const li = document.createElement("li");
          li.textContent = i18n.t("clean_missing_more").replace("{n}", String(affected.length - 5));
          listEl.appendChild(li);
        }
      }

      const done = (value: boolean) => {
        document.removeEventListener("keydown", onKey);
        overlay.remove();
        resolve(value);
      };
      const onKey = (e: KeyboardEvent) => {
        if (e.key === "Escape") {
          e.preventDefault();
          done(false);
        }
      };
      document.addEventListener("keydown", onKey);
      overlay.querySelector("#clean-cancel")?.addEventListener("click", () => done(false));
      overlay.querySelector("#clean-confirm")?.addEventListener("click", () => done(true));
      overlay.addEventListener("click", (e) => { if (e.target === overlay) done(false); });
      (overlay.querySelector("#clean-cancel") as HTMLButtonElement | null)?.focus();
    });
  }

  /** IS-45 — Var olan pakete içe aktarma: önizleme + birleştirme farkı. */
  private async showImportIntoProfileModal(presetName: string): Promise<void> {
    const profile = profileStore.getProfiles().find(p => p.name === presetName);
    if (!profile) return;

    let file: string | string[] | null = null;
    try {
      file = await open({
        multiple: false,
        filters: [{ name: i18n.t('preset_import_filter'), extensions: ["rws", "rmod", "json", "txt", "xml"] }]
      });
    } catch (err: any) {
      Toast.show(`${i18n.t('preset_import_read_error')}: ${err?.message || err}`, "error");
      return;
    }
    if (typeof file !== "string") return;

    try {
      const content = await ModService.readTextFile(file);
      const ext = (file.split(".").pop() || "").toLowerCase();
      const entries = parseModList(content, ext);
      if (entries.length === 0) {
        Toast.show(i18n.t('preset_import_empty'), "warning");
        return;
      }
      const { resolved, missing } = resolveImportEntries(entries, modStore.getMods());
      const existing = new Set((profile.active_mods || []).map(id => id.toLowerCase()));
      const additions = resolved.filter(id => !existing.has(id.toLowerCase()));
      const fileLabel = file.split(/[\\/]/).pop() || file;

      const confirmed = await this.showImportPreviewDialog(presetName, fileLabel, additions.length, missing.length, resolved.length, additions);
      if (!confirmed) return;

      const before = [...(profile.active_mods || [])];
      const beforeDead = [...(profile.dead_mods || [])];
      const beforeHealth = profile.health;
      const merged = [...before, ...additions];
      const deadMerged = Array.from(new Set([...beforeDead, ...missing]));
      const health: "normal" | "has_kayip" | "bozuk" = deadMerged.length > 0 ? "has_kayip" : (beforeHealth || "normal");

      profileStore.commitWorkspace(presetName, {
        activeMods: merged,
        deadMods: deadMerged,
        health,
        historyEntry: {
          type: "import",
          changed_ids: additions,
          old_active_mods: before,
          new_active_mods: merged,
          timestamp: Date.now()
        }
      });

      if (profileStore.getSelectedName() === presetName) {
        const fresh = profileStore.getProfiles().find(p => p.name === presetName);
        if (fresh) modStore.loadWorkspaceFromProfile(fresh);
        this.updateProfileLabel(presetName);
        this.updateApplyButtonState();
      }
      this.renderPresets(profileStore.getProfileNames());
      Toast.show(i18n.t("toast_imported_count").replace("{n}", String(additions.length)).replace("{name}", presetName), "success");
    } catch (err: any) {
      Toast.show(`${i18n.t('preset_import_read_error')}: ${err?.message || err}`, "error");
    }
  }

  private showImportPreviewDialog(
    presetName: string,
    fileLabel: string,
    additionCount: number,
    missingCount: number,
    resolvedCount: number,
    additions: string[]
  ): Promise<boolean> {
    return new Promise((resolve) => {
      const overlay = document.createElement("div");
      overlay.className = "industrial-popup-overlay";
      overlay.innerHTML = `
        <div class="industrial-popup w-[430px] max-w-[calc(100vw-48px)]" role="dialog" aria-modal="true">
          <h3>İÇE AKTAR (BU PAKETE)</h3>
          <p id="import-target" class="text-xs text-slate-400 leading-relaxed mb-2"></p>
          <div class="consistency-counts">
            <div class="consistency-row">
              <span class="consistency-label">Eşleşen</span>
              <span class="consistency-value" id="import-resolved"></span>
            </div>
            <div class="consistency-row">
              <span class="consistency-label">Yeni eklenecek</span>
              <span class="consistency-value" id="import-additions"></span>
            </div>
            <div class="consistency-row">
              <span class="consistency-label">Eksik (kayıp)</span>
              <span class="consistency-value" id="import-missing"></span>
            </div>
          </div>
          <p id="import-file" class="text-[10px] font-mono text-slate-400 mt-2 mb-0"></p>
          <div class="industrial-popup-actions">
            <button type="button" class="btn-cancel" id="import-cancel">Vazgeç</button>
            <button type="button" class="btn-confirm" id="import-confirm">İçe aktar</button>
          </div>
        </div>`;
      document.body.appendChild(overlay);

      const targetEl = overlay.querySelector("#import-target");
      if (targetEl) targetEl.textContent = `Hedef paket: ${presetName} · ${additions.length} yeni mod birleştirilecek.`;
      const resolvedEl = overlay.querySelector("#import-resolved");
      if (resolvedEl) resolvedEl.textContent = `${resolvedCount}`;
      const additionsEl = overlay.querySelector("#import-additions");
      if (additionsEl) additionsEl.textContent = `${additionCount}`;
      const missingEl = overlay.querySelector("#import-missing");
      if (missingEl) missingEl.textContent = `${missingCount}`;
      const fileEl = overlay.querySelector("#import-file");
      if (fileEl) fileEl.textContent = fileLabel;

      const done = (value: boolean) => {
        document.removeEventListener("keydown", onKey);
        overlay.remove();
        resolve(value);
      };
      const onKey = (e: KeyboardEvent) => {
        if (e.key === "Escape") {
          e.preventDefault();
          done(false);
        }
      };
      document.addEventListener("keydown", onKey);
      overlay.querySelector("#import-cancel")?.addEventListener("click", () => done(false));
      overlay.querySelector("#import-confirm")?.addEventListener("click", () => done(true));
      overlay.addEventListener("click", (e) => { if (e.target === overlay) done(false); });
      (overlay.querySelector("#import-cancel") as HTMLButtonElement | null)?.focus();
    });
  }

  private setupSplitters() {
    const uiWorkspace = document.getElementById("ui-workspace");
    const uiMainContainer = document.getElementById("ui-main-container");
    const leftRightSplitter = document.getElementById("left-right-splitter");
    const mainInspectorSplitter = document.getElementById("main-inspector-splitter");
    const libraryPane = document.getElementById("ui-library-pane");
    const activePane = document.getElementById("ui-active-pane");
    const inspectorPane = document.getElementById("ui-inspector");

    let isDragging = false;
    let activeSplitter: HTMLElement | null = null;
    let splitterRaf: number | null = null;

    const startDragging = (_e: MouseEvent, splitter: HTMLElement) => {
      isDragging = true;
      activeSplitter = splitter;
      document.body.style.cursor = splitter.id === "left-right-splitter" ? "ew-resize" : "ew-resize";
      document.body.classList.add("select-none");
    };

    const drag = (e: MouseEvent) => {
      if (!isDragging || !activeSplitter) return;
      if (splitterRaf !== null) return;
      splitterRaf = requestAnimationFrame(() => {
        splitterRaf = null;
        if (activeSplitter!.id === "left-right-splitter" && uiWorkspace && libraryPane && activePane) {
          const totalWidth = uiWorkspace.offsetWidth;
          const newLibraryWidth = e.clientX - uiWorkspace.getBoundingClientRect().left;
          const minWidth = 200;
          if (newLibraryWidth > minWidth && (totalWidth - newLibraryWidth - activeSplitter!.offsetWidth) > minWidth) {
            libraryPane.style.flexBasis = `${newLibraryWidth}px`;
            activePane.style.flexBasis = `${totalWidth - newLibraryWidth - activeSplitter!.offsetWidth}px`;
          }
        } else if (activeSplitter!.id === "main-inspector-splitter" && uiMainContainer && inspectorPane) {
          const appShell = document.getElementById("app-shell");
          if (!appShell) return;
          const totalWidth = appShell.offsetWidth;
          const newMainWidth = e.clientX - uiMainContainer.getBoundingClientRect().left;
          const minWidth = 200;
          const maxInspectorWidth = 480;
          const newInspectorWidth = totalWidth - newMainWidth - activeSplitter!.offsetWidth;
          if (newMainWidth > minWidth && newInspectorWidth > minWidth && newInspectorWidth <= maxInspectorWidth) {
            uiMainContainer.style.flexBasis = `${newMainWidth}px`;
            inspectorPane.style.flexBasis = `${newInspectorWidth}px`;
          }
        }
      });
    };

    const stopDragging = () => {
      isDragging = false;
      activeSplitter = null;
      if (splitterRaf !== null) { cancelAnimationFrame(splitterRaf); splitterRaf = null; }
      document.body.style.cursor = "default";
      document.body.classList.remove("select-none");
    };

    leftRightSplitter?.addEventListener("mousedown", (e) => startDragging(e, leftRightSplitter));
    mainInspectorSplitter?.addEventListener("mousedown", (e) => startDragging(e, mainInspectorSplitter));

    document.addEventListener("mousemove", drag);
    document.addEventListener("mouseup", stopDragging);
  }
}

window.addEventListener("DOMContentLoaded", () => {
  new App();
  // Açılışta sessiz sürüm kontrolü: hata (ağ yok, sürüm yok) kullanıcıya gösterilmez
  findUpdate()
    .then((u) => u && Toast.show(i18n.t("update_available").replace("{v}", u.version), "info"))
    .catch(() => {});
});
