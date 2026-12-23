import { debugConsole } from "./services/debugConsole";
import { settingsStore } from "./store/settingsStore";
import { profileStore } from "./store/profileStore";
import { modStore, type MissingDependency } from "./store/modStore";
import { ModService } from "./services/modService";
import { modRefStore } from "./services/modRefStore";
import { CORE_PACKAGE_ID, isCoreModId, isDlcModId, isScenarioId, normalizeModId, scenarioWorkshopId, toModList } from "./utils/modId";
import { ModList } from "./components/mod-list/ModList";
import { ModDetailPanel } from "./components/mod-list/ModDetailPanel";
import { Toast } from "./components/shared/Toast";
import { i18n } from "./services/i18nService";
import { getVersion } from "@tauri-apps/api/app";
import { LINK_ICON } from "./ui/sourceIcons";
import { gameVersion } from "./services/gameVersion";
import { gameErrors } from "./services/gameErrors";
import { ScenarioService } from "./services/scenarioService";
import { setupSuspectBar } from "./ui/suspectBar";
import { toggleHistoryMenu } from "./ui/historyMenu";
import { workshopStatus } from "./components/mod-list/workshopStatus";
import { showExportDialog } from "./ui/exportDialog";
import { offerUpdate } from "./ui/updateDialog";
import { importMods, setupModDrop } from "./ui/importMods";
import { openModPage, type PackPreset } from "./services/libraryService";
import { confirmAction } from "./components/shared/ConfirmModal";
import { enhanceSelects } from "./ui/select";
import { windowManager } from "./services/windowManager";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { mergeGroups, parseModList, parseModListGroups, type ModListGroup, resolveImportEntries } from "./services/modListIO";
import { diffLists, sameList } from "./utils/listDelta";
import type { ModsConfig, ModMetadata, ModGroup } from "./types";

type MissingDep = MissingDependency & { requiredBy: string[] };
type OrderIssue = { mod: string; before: string; pair: string; reason: "dependency" | "loadAfter" | "loadBefore" };

class App {
  private detailPanel: ModDetailPanel;
  /** İçe aktarma akışı — modal kapanınca sıfırlanır */
  private importState: { path: string; resolved: string[]; missing: string[]; groups: ModListGroup[] } | null = null;
  /** Dışa aktarma için önbelleklenen ModsConfig.xml (versiyon + expansion bilgisi) */
  /** UYGULA çift tıklama kilidi (IS-27) */
  private applying = false;
  /** Oyunun dosyasında oyunun kendisi var mı? Yoksa liste aynı olsa da yeniden yazılır. */
  private gameHasCore = true;
  /** Oyunun klasöründe duran senaryolar; henüz okunmadıysa `null`. */
  private gameScenarios: string[] | null = null;
  /** Oyuna yazma sayacı: yazma sırasında okunmuş senaryo listesi bayattır. */
  private applyCount = 0;
  /** BAŞLAT'a art arda basılınca oyun iki kez açılmasın. */
  private launching = false;
  private gameState: "closed" | "starting" | "running" = "closed";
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

    // Tarama beklenmeden kayıtlı liste görünsün; bundan önce hiçbir şey profile yazılmaz.
    await profileStore.ready();
    const startProfile = profileStore.getActiveProfile();
    if (startProfile) modStore.loadWorkspaceFromProfile(startProfile);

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
      // Oyundaki liste her açılışta dosyadan okunur ve Default'a işlenir; seçili preset'e dokunulmaz.
      const syncActiveProfile = async () => {
        if (!profileStore.getActiveProfile()) profileStore.selectProfile(profileStore.getDefaultName());
        await this.restoreHalfList();
        await this.readGameList();
        this.adoptScenariosOnce();
        const active = profileStore.getActiveProfile();
        if (active) modStore.loadWorkspaceFromProfile(active);
        this.updateProfileLabel(profileStore.getSelectedName());
        this.updateApplyButtonState();
        void this.refreshScenarioContent();
        void this.refreshErrors();
      };

      let profileSyncStarted = false;
      const runProfileSync = () => {
        if (profileSyncStarted) return;
        profileSyncStarted = true;
        void syncActiveProfile();
      };

      // Rust tarama ilerlemesini dinle → skeleton'da canlı "x / y" göster
      listen<{ current: number; total: number }>("mods-scan-progress", (e) => {
        this.setLoadStage(2, `${e.payload.current} / ${e.payload.total}`);
      }).catch(() => {});

      // Modları chunk chunk yükle (Rust tek seferde gönderir, frontend kademeli işler)
      this.setLoadStage(2);
      this.scanLibrary(finalSettings.rimworld_mods_path, finalSettings.db_path)
        .then(({ mods, scenarios }) => {
          this.gameScenarios = scenarios;
          console.log("[DEBUG main.ts] scanMods sonucu - toplam mod:", mods.length);

          // Veri geldi → son aşama: arayüz inşası (chunk'lar)
          this.setLoadStage(3);

          const chunkSize = 100;
          let index = 0;
          this.updateLoadingProgress(0, mods.length);

          const finishLoading = () => {
            void workshopStatus.load();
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

            this.gameOrder = null;
            // Gerçek yükleme bitti — per-panel göstergeleri kapat
            this.updateLoadingProgress(mods.length, mods.length);
            this.hideShelfLoading();
            this.updateApplyButtonState();
            runProfileSync();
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

    // Topluluk kuralları: sıralama ve uyumsuzluk uyarıları kullanır; inmezse son kopyayla sürer.
    void ModService.loadCommunityRules()
      .then(list => {
        modStore.setCommunityConflicts(list);
        this.gameOrder = null;
        return this.refreshGameOrder();
      })
      .catch(err => console.warn("Topluluk kurallari yuklenemedi:", err));

    // SteamCMD penceresi indirme bitince yayın yapar → kütüphaneyi arka planda tazele
    listen("mods-library-changed", () => { void this.refreshLibraryQuiet(); }).catch(() => {});

    void gameVersion().then(v => modStore.setGameVersion(v));
    workshopStatus.subscribe(() => modStore.refreshView());
    // Kütüphane penceresinin listeyle ilgili istekleri: listeyi yalnız bu pencere değiştirir.
    void listen<{ ids: string[] }>("library-activate", async (e) => {
      await this.refreshLibraryQuiet();
      const active = new Set(modStore.getActiveProfileMods());
      const ids = e.payload.ids.map(normalizeModId).filter(id => !active.has(id));
      if (ids.length > 0) modStore.placeActiveMods(ids);
      Toast.show(i18n.t("lib_activated").replace("{n}", String(ids.length)), "success");
    });
    void listen<{ ids: string[] }>("library-deactivate", (e) => this.deactivateMods(e.payload.ids));
    void listen<{ ids: string[]; name: string }>("library-group", async (e) => {
      await this.refreshLibraryQuiet();
      const { ids, name } = e.payload;
      const group = modStore.getGroups().find(g => g.name === name)?.id ?? modStore.createGroup(name);
      ids.forEach(id => modStore.addModToGroup(group, id));
      Toast.show(i18n.t("lib_grouped").replace("{n}", String(ids.length)).replace("{name}", name), "success");
    });
    void listen<{ path: string }>("library-import-list", (e) => void this.importListFile(e.payload.path));
    void listen<PackPreset>("library-import-preset", (e) => void this.offerPreset(e.payload));
    setupModDrop({
      onAdded: () => this.refreshLibraryQuiet(),
      onList: (path) => void this.importListFile(path),
      onPreset: (preset) => void this.offerPreset(preset)
    });

    // Elle yenileme düğmeleri (kütüphane + aktif rafı) — aynı veri kaynağından yeniden tarar
    for (const btnId of ["btn-refresh-library", "btn-refresh-active"]) {
      document.getElementById(btnId)?.addEventListener("click", () => {
        void this.refreshLibraryQuiet(document.getElementById(btnId));
      });
    }

    // Ayarlar penceresinden yapılan değişiklikleri ana pencereye yansıt
    this.setupSettingsSync();

    new ModList("ui-active-shelves", "ui-library-shelves", this.detailPanel);
    setupSuspectBar();
    this.setupGameState();

    // Dil değişince tüm arayüz metinlerini güncelle + başlangıçta uygula
    document.addEventListener('lang-changed', () => {
      i18n.applyI18n();
      this.detailPanel.refresh();
      this.updateProfileLabel();
      this.updateApplyButtonState();
      this.renderPresets(profileStore.getProfileNames());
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
      this.updateUndoRedoButtons();
      this.updateApplyButtonState();
      void this.refreshGameOrder();
    });
    this.updateApplyButtonState();

    await this.setupUIListeners();
    this.setupSplitters();

    // Varsayılan klasörün o anki hâli: pencere öne gelince ve dakikada bir tara.
    window.addEventListener("focus", () => {
      void this.refreshLibraryQuiet().then(() => this.refreshErrors());
    });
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
    if (!needsExe) await this.followGameExe();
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

  /** Oyun güncellenince açılış dosyasının adı değişebilir (1.7: `RimWorld.exe`); ayar onu izler. */
  private async followGameExe(): Promise<string> {
    const settings = settingsStore.getSettings();
    const path = settings.rimworld_exe_path;
    const now = path ? await ModService.currentGameExe(path).catch(() => path) : path;
    if (now && now !== path) settingsStore.setSettings({ ...settings, rimworld_exe_path: now });
    return now || path;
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
    const resolved = (name || profileStore.getSelectedName() || profileStore.getDefaultName()).toLocaleUpperCase(i18n.getCurrentLang());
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
  /** Modlar ve senaryolar tek listede. Mods klasöründeki senaryolar tarama öncesinde depoya alınır. */
  private async scanLibrary(modsPath: string, dbPath: string): Promise<{ mods: ModMetadata[]; scenarios: string[] | null }> {
    const found = await ScenarioService.list().catch(err => {
      console.warn("Senaryolar okunamadi:", err);
      return null;
    });
    const mods = await ModService.scanMods(modsPath, dbPath);
    // Okunamayan senaryo silinmiş sayılmasın.
    const scenarios = found?.mods ?? modStore.getMods().filter(m => m.scenario);
    return { mods: [...mods, ...scenarios], scenarios: found?.active ?? null };
  }

  private async refreshScenarioContent(): Promise<void> {
    if (!modStore.getMods().some(m => m.scenario)) return;
    try {
      modStore.setScenarioContent((await ScenarioService.content()) ?? {});
    } catch (err) {
      console.warn("Senaryo icerigi okunamadi:", err);
    }
  }

  /** Son oyunun kaydı değiştiyse kartlardaki hata işaretlerini yeniler. */
  private refreshErrors(): Promise<void> {
    if (!this.libraryReady) return Promise.resolve();
    const inGame = new Set(profileStore.getSavedDefaultMods());
    return gameErrors.refresh(
      modStore.getMods()
        .filter(m => !m.isDead && !m.scenario && m.dir_path)
        .map(({ package_id, name, dir_path }) => ({ package_id, name, dir_path, active: inGame.has(package_id) }))
    );
  }

  /**
   * Oyunun Scenarios klasörü program dışından değişti (oyunda senaryo kaydedildi, silindi).
   * Default'a ve ekrandaki listeye yansır; yoksa sonraki KAYDET o senaryoyu oyundan kaldırırdı.
   */
  private followGameScenarios(active: string[]): void {
    const before = this.gameScenarios ?? [];
    this.gameScenarios = active;
    const added = active.filter(id => !before.includes(id));
    const removed = before.filter(id => !active.includes(id));
    if (added.length + removed.length === 0) return;
    const follow = (list: string[]) => toModList([...list.filter(id => !removed.includes(id)), ...added]);
    const profile = profileStore.getActiveProfile();
    const reload = profileStore.adoptGameList(follow(profileStore.getSavedDefaultMods()));
    if (profile?.isDefault && reload) modStore.loadWorkspaceFromProfile(profile);
    else modStore.replaceActiveMods(follow(modStore.getActiveProfileMods()), "game");
  }

  /** Senaryolar preset'e sonradan dahil oldu: eski preset'ler oyunda duranları kaybetmesin. */
  private adoptScenariosOnce(): void {
    const key = "rimui_scenarios_adopted";
    if (!this.gameScenarios || localStorage.getItem(key)) return;
    for (const p of profileStore.getProfiles()) {
      if (p.isDefault || this.gameScenarios.length === 0) continue;
      profileStore.commitWorkspace(p.id || p.name, { activeMods: [...p.active_mods, ...this.gameScenarios], historyType: "game" });
    }
    localStorage.setItem(key, "1");
  }

  /** 1.2.4'teki "Bozuk modu bul" yarıda kaldıysa oyunun dosyasında yarım liste vardır; aslı geri yazılır. */
  private async restoreHalfList(): Promise<void> {
    const key = "rimui_bisect";
    const raw = localStorage.getItem(key);
    if (!raw) return;
    try {
      const saved = JSON.parse(raw) as { written?: boolean; before?: string[] };
      if (saved.written && saved.before?.length && !(await this.saveWorkspaceToModsConfig(saved.before))) return;
    } catch {
      // Bozuk kayıt: geri yazılacak liste yok.
    }
    localStorage.removeItem(key);
  }

  /** Tazelemeler sıraya girer: bekleyen, kendinden önceki değişikliği de görmüş olur. */
  private libraryRefresh: Promise<void> = Promise.resolve();
  private waitingRefresh: Promise<void> | null = null;
  private refreshLibraryQuiet(busyEl?: HTMLElement | null): Promise<void> {
    // Sırada henüz başlamamış bir tazeleme varsa bu değişikliği o da görür; istekler birikmez.
    if (this.waitingRefresh && !busyEl) return this.waitingRefresh;
    const next = this.libraryRefresh.then(() => {
      if (this.waitingRefresh === next) this.waitingRefresh = null;
      return this.runLibraryRefresh(busyEl);
    });
    this.libraryRefresh = this.waitingRefresh = next;
    return next;
  }

  private async runLibraryRefresh(busyEl?: HTMLElement | null): Promise<void> {
    const s = settingsStore.getSettings();
    if (!s.rimworld_mods_path || !s.db_path) return;
    // İlk yükleme hâlâ sürüyorsa karışmasın
    if (modStore.isLoading()) return;
    busyEl?.classList.add("spinning");
    try {
      const applied = this.applyCount;
      const { mods, scenarios } = await this.scanLibrary(s.rimworld_mods_path, s.db_path);
      const res = modStore.syncMods(mods);
      if (scenarios && !this.applying && applied === this.applyCount) this.followGameScenarios(scenarios);
      if (res.added + res.updated + res.removed > 0) void this.refreshScenarioContent();
      modStore.setGameVersion(await gameVersion());
      void workshopStatus.load();
      this.gameOrder = null;
      void this.refreshGameOrder();
      this.ensureActiveGhosts();
      this.persistActiveRefs();
      if (res.added > 0 || res.removed > 0) {
        Toast.show(i18n.t("toast_library_sync_added").replace("{n}", String(res.added)), "success");
      }
      console.log("[main.ts] Kütüphane arka planda senkronize edildi:", res);
    } catch (err) {
      console.warn("[main.ts] Arka plan kütüphane tazelemesi başarısız:", err);
    } finally {
      busyEl?.classList.remove("spinning");
    }
  }

  /**
   * Mod listesi dosyasını okur. `.rimui` ise eksik modların adı ve bağlantısı kaydedilir,
   * içinde mod dosyaları varsa onlar da kütüphaneye kurulur.
   */
  private async readListFile(path: string): Promise<{ entries: string[]; groups: ModListGroup[] }> {
    const content = await ModService.readModList(path);
    const extension = (path.split(".").pop() || "").toLowerCase();
    if (extension === "rimui") {
      modRefStore.addFromPack((JSON.parse(content) as PackPreset).info ?? {});
      await importMods([path], { onAdded: () => this.refreshLibraryQuiet(), onList: () => {}, onPreset: () => {} });
    }
    const scenarios = extension === "rimui" ? (JSON.parse(content) as PackPreset).scenarios ?? [] : [];
    return { entries: [...parseModList(content, extension), ...scenarios], groups: parseModListGroups(content) };
  }

  /** Bırakılan mod listesi dosyasından preset önerir. */
  private async importListFile(path: string): Promise<void> {
    try {
      const file = path.split(/[\\/]/).pop() || path;
      const { entries, groups } = await this.readListFile(path);
      if (entries.length === 0) {
        Toast.show(i18n.t("preset_import_empty"), "warning");
        return;
      }
      const { resolved, missing } = resolveImportEntries(entries, modStore.getMods());
      await this.offerPreset({ name: file.replace(/\.[^.]+$/, ""), mods: [...resolved, ...missing], groups });
    } catch (err) {
      Toast.show(`${i18n.t("preset_import_read_error")}: ${err}`, "error");
    }
  }

  /** Dışarıdan gelen mod listesini sorarak yeni preset yapar. */
  private async offerPreset(pack: PackPreset): Promise<void> {
    modRefStore.addFromPack(pack.info ?? {});
    await this.refreshLibraryQuiet();
    const mods = toModList([...pack.mods, ...(pack.scenarios ?? [])]);
    const missing = mods.filter(id => { const m = modStore.findMod(id); return !m || m.isDead; });
    const lines = [i18n.t("pack_mod_count").replace("{n}", String(mods.length))];
    if (missing.length > 0) lines.push(i18n.t("pack_missing").replace("{n}", String(missing.length)));
    if (!(await confirmAction(i18n.t("pack_create_title").replace("{name}", pack.name), i18n.t("pack_create"), lines))) return;
    let name = pack.name;
    for (let i = 2; profileStore.getProfileNames().includes(name); i++) name = `${pack.name} (${i})`;
    if (!profileStore.addProfile(name, mods, mergeGroups([], pack.groups), pack.description ?? "", missing, missing.length > 0 ? "has_kayip" : "normal")) return;
    this.switchToProfile(name);
    Toast.show(i18n.t("toast_preset_created").replace("{name}", name), "success");
  }

  /** Bütün presetler tek listede: çok sayıda preset adıyla aranıp seçilir. */
  private togglePresetPanel(): void {
    const button = document.getElementById("btn-all-presets");
    const open = document.querySelector(".preset-panel");
    if (open) {
      open.dispatchEvent(new Event("close"));
      return;
    }
    const panel = document.createElement("div");
    panel.className = "preset-panel";
    const search = document.createElement("input");
    search.type = "search";
    search.className = "lib-search";
    search.placeholder = i18n.t("presets_search");
    const list = document.createElement("div");
    list.className = "preset-panel-list";
    panel.append(search, list);

    const listeners = new AbortController();
    const close = () => {
      listeners.abort();
      panel.remove();
      button?.setAttribute("aria-expanded", "false");
    };
    const render = () => {
      const lang = i18n.getCurrentLang();
      const query = search.value.trim().toLocaleLowerCase(lang);
      const selected = profileStore.getSelectedName();
      const rows = profileStore.getProfiles().filter(p => p.name.toLocaleLowerCase(lang).includes(query)).map(p => {
        const row = document.createElement("button");
        row.type = "button";
        row.className = "preset-panel-row";
        row.setAttribute("aria-current", String(p.name === selected));
        const letter = document.createElement("span");
        letter.className = "preset-panel-letter";
        letter.style.color = this.getPresetColor(p.name);
        letter.textContent = p.name.charAt(0).toLocaleUpperCase(lang);
        const name = document.createElement("span");
        name.className = "preset-panel-name";
        name.textContent = name.title = p.name;
        const count = document.createElement("span");
        count.className = "preset-panel-count";
        count.textContent = `${p.active_mods.length} MOD`;
        row.append(letter, name, count);
        row.addEventListener("click", () => {
          this.switchToProfile(p.name);
          close();
        });
        row.addEventListener("contextmenu", (e) => {
          e.preventDefault();
          this.showPresetContextMenu(e, p.name);
        });
        return row;
      });
      list.replaceChildren(...rows);
    };
    const { signal } = listeners;
    panel.addEventListener("close", close, { signal });
    search.addEventListener("input", render, { signal });
    search.addEventListener("keydown", (e) => {
      if (e.key === "Enter") (list.firstElementChild as HTMLElement | null)?.click();
    }, { signal });
    document.addEventListener("keydown", (e) => { if (e.key === "Escape") close(); }, { signal });
    document.addEventListener("pointerdown", (e) => {
      if (!(e.target as HTMLElement).closest(".preset-panel, #btn-all-presets, .industrial-context-menu")) close();
    }, { signal });
    render();
    document.body.append(panel);
    button?.setAttribute("aria-expanded", "true");
    search.focus();
    list.querySelector('[aria-current="true"]')?.scrollIntoView({ block: "nearest" });
  }

  private deactivateMods(ids: string[]): void {
    const active = new Set(modStore.getActiveProfileMods());
    const found = ids.map(normalizeModId).filter(id => active.has(id));
    if (found.length > 0) modStore.toggleMods(found);
    Toast.show(i18n.t("toast_deactivated").replace("{n}", String(found.length)), "success");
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
      modStore.markModAsDead(id, ref?.name, ref?.workshop_id ?? scenarioWorkshopId(id));
    }
  }

  /** ModsConfig.xml'i okuyup Default'a işler. */
  private async readGameList(): Promise<boolean> {
    const path = settingsStore.getSettings().rimworld_config_path;
    if (!path) return false;
    try {
      const config = await ModService.readModsConfig(path);
      if (this.adoptGameList(config.active_mods, false) === "reset") {
        Toast.show(i18n.t("toast_game_reset_startup"), "warning");
      }
      return true;
    } catch (err) {
      console.warn("ModsConfig.xml okunamadi:", err);
      return false;
    }
  }

  /**
   * Oyundaki listeyi Default'a işler. RimWorld mod yükleme hatasında listeyi
   * yalnız resmî içeriğe sıfırlar; `keepOnReset` ile önceki liste taslak olarak ekranda kalır.
   */
  private adoptGameList(rawMods: string[], keepOnReset: boolean): "same" | "changed" | "reset" {
    // Boş liste yarım yazılmış veya bozuk dosyadır: oyun kendisi olmadan liste yazmaz.
    if (rawMods.length === 0) return "same";
    this.gameHasCore = rawMods.some(isCoreModId);
    const previous = profileStore.getSavedDefaultMods();
    // Senaryolar dosyada yazmaz; oyunun kendi klasöründen bilinir.
    const next = toModList([...rawMods, ...(this.gameScenarios ?? previous.filter(isScenarioId))]);
    if (sameList(previous, next)) return "same";
    const official = (id: string) => id.startsWith("ludeon.") || isScenarioId(id);
    const reset = next.every(official) && !previous.every(official);
    profileStore.adoptGameList(next, reset && keepOnReset);
    return reset ? "reset" : "changed";
  }

  /** ModsConfig.xml program dışından değişirse Default'a yansıtır; seçili preset değişmez. */
  private setupModsConfigWatcher() {
    let debounceTimer: number | undefined;
    listen<ModsConfig>("mods-config-changed", (event) => {
      window.clearTimeout(debounceTimer);
      // Atomik yazma tek işte birden fazla olay üretir; sonuncusu geçerlidir.
      debounceTimer = window.setTimeout(() => {
        const result = this.adoptGameList(event.payload.active_mods, true);
        if (result === "same") return;
        const active = profileStore.getActiveProfile();
        if (active?.isDefault) modStore.loadWorkspaceFromProfile(active);
        this.updateApplyButtonState();
        this.renderPresets(profileStore.getProfileNames());
        const key = result === "reset"
          ? "toast_game_reset_config"
          : active?.isDefault && this.isGamePending() ? "toast_config_changed_draft" : "toast_config_changed";
        Toast.show(
          i18n.t(key).replace("{count}", String(profileStore.getSavedDefaultMods().length)),
          result === "reset" ? "warning" : "info"
        );
      }, 250);
    }).catch(err => {
      console.warn("mods-config-changed event listener kurulamadi:", err);
    });
  }

  // ModsConfig.xml'e kaydet (BAŞLAT butonu için)
  private async saveWorkspaceToModsConfig(activeMods: string[]): Promise<boolean> {
    const settings = settingsStore.getSettings();
    if (!settings.rimworld_config_path) {
      Toast.show(i18n.t("toast_config_path_missing"), "error");
      return false;
    }

    // Sıra olduğu gibi yazılır; sıralama yalnız SIRALA'da yapılır.
    // Dosyadaki sürüm kurulu oyununkinden farklıysa oyun mod listesini sıfırlar.
    let currentVersion = (await ModService.installedVersion(settings.rimworld_mods_path || "")) ?? undefined;
    let currentKnownExpansions: string[] = [];

    try {
      const currentConfig = await ModService.readModsConfig(settings.rimworld_config_path);
      currentVersion ??= currentConfig.version;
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
      return true;
    } catch (err: any) {
      Toast.show(i18n.t("toast_save_failed") + " " + err.toString(), "error");
      return false;
    }
  }

  /**
   * Ekrandaki listeyi oyuna yazar (KAYDET ve BAŞLAT'ın ortak adımı). Default seçiliyse
   * taslak kalıcı olur; preset seçiliyse Default yalnız oyundaki listeyi izler.
   */
  private async handleApplyToGame(): Promise<boolean> {
    if (this.applying) return false;
    // Boş liste modsuz oyundur; ama modlar henüz okunmadıysa boşluk gerçek değildir.
    if (!this.libraryReady && modStore.getActiveProfileMods().length === 0) return false;

    this.applying = true;
    try {
      let written: string[];
      try {
        written = await this.resolveGameList();
      } catch (err) {
        Toast.show(i18n.t("toast_sorted_fail"), "error");
        return false;
      }
      if (!(await this.applyScenarios(written))) return false;
      const file = await ModService.withCore(written, id => modStore.findMod(id)).catch(() => [CORE_PACKAGE_ID, ...written]);
      if (!(await this.saveWorkspaceToModsConfig(file))) return false;
      this.gameHasCore = true;
      const active = profileStore.getActiveProfile();
      if (active?.isDefault && sameList(active.active_mods || [], written)) profileStore.saveDefault();
      else profileStore.adoptGameList(written);
      Toast.show(i18n.t("toast_applied"), "success");
      this.renderPresets(profileStore.getProfileNames());
      return true;
    } finally {
      this.applying = false;
      this.applyCount++;
      this.updateApplyButtonState();
    }
  }

  /** Listedeki senaryoları oyunun klasörüne koyar, diğerlerini depoya alır. */
  private async applyScenarios(list: string[]): Promise<boolean> {
    const wanted = list.filter(id => isScenarioId(id) && modStore.findMod(id)?.isDead === false);
    if (wanted.length === 0 && !this.gameScenarios?.length) return true;
    try {
      await ScenarioService.apply(wanted);
      this.gameScenarios = wanted;
      return true;
    } catch (err) {
      Toast.show(`${i18n.t("toast_save_failed")} ${err}`, "error");
      return false;
    }
  }

  /** Oyun güncellendi ama dosyada hâlâ eski sürüm yazıyor: bu hâliyle açılırsa liste sıfırlanır. */
  private async isConfigVersionStale(): Promise<boolean> {
    const settings = settingsStore.getSettings();
    const minor = (v?: string | null) => v?.match(/^\d+\.\d+/)?.[0];
    const installed = minor(await ModService.installedVersion(settings.rimworld_mods_path || ""));
    const config = await ModService.readModsConfig(settings.rimworld_config_path || "").catch(() => null);
    return !!installed && !!config && minor(config.version) !== installed;
  }

  /** BAŞLAT: eksik bağımlılığı sorar, gerekiyorsa oyuna yazar ve oyunu açar. */
  /** Açık oyunu zorla kapatır. Düğmeyi eski hâline "game-state" olayı döndürür. */
  private async handleCloseGame(): Promise<void> {
    if (!(await this.confirm(i18n.t("close_game_title"), i18n.t("close_game_message"), i18n.t("close_game_confirm")))) return;
    // Onay beklerken oyun kendisi kapanmış olabilir.
    if (this.gameState !== "running") return;
    const button = document.getElementById("btn-launch-game") as HTMLButtonElement | null;
    if (button) button.disabled = true;
    try {
      await invoke("close_game");
    } catch (err) {
      if (button) button.disabled = false;
      Toast.show(String(err), "error");
    }
  }

  private async handleLaunch(): Promise<void> {
    if (this.gameState === "running") return this.handleCloseGame();
    if (this.launching || this.gameState !== "closed") return;
    this.launching = true;
    try {
      const exe = await this.followGameExe();
      if (!exe) {
        Toast.show(i18n.t("toast_exe_path_missing"), "error");
        return;
      }
      const missing = this.collectMissingDependencies();
      if (missing.length > 0) {
        const choice = await this.showMissingDepsDialog(undefined, true);
        if (choice === "cancel") return;
        if (choice === "add") this.addInstalledDependencies();
      }
      this.setGameState("starting");
      // Default'ta sıra kullanıcınındır; ihlal yalnız bildirilir.
      if (!this.isPresetSelected()) {
        const issues = await this.findOrderIssues();
        if (issues.length > 0) Toast.show(i18n.t("toast_order_issues").replace("{n}", String(issues.length)), "warning");
      }
      if ((this.isGamePending() || (await this.isConfigVersionStale())) && !(await this.handleApplyToGame())) {
        this.setGameState("closed");
        return;
      }
      // Bundan sonrasını "game-state" olayı bildirir.
      await ModService.launchGame(exe);
    } catch (err) {
      this.setGameState("closed");
      Toast.show(i18n.t("toast_launch_failed") + " " + err, "error");
    } finally {
      this.launching = false;
    }
  }

  /** Yalnız BAŞLAT düğmesi değişir; oyun açılırken ve açıkken listeler, preset'ler ve KAYDET çalışır. */
  private setGameState(state: "closed" | "starting" | "running"): void {
    this.gameState = state;
    const button = document.getElementById("btn-launch-game") as HTMLButtonElement | null;
    const label = button?.querySelector("span");
    if (!button || !label) return;
    const [text, title] = { closed: ["launch", "launch_title"], starting: ["launch_starting", "launch_title"], running: ["launch_running", "launch_running_title"] }[state];
    label.dataset.i18n = text;
    label.textContent = i18n.t(text);
    button.dataset.i18nTitle = title;
    button.title = i18n.t(title);
    button.disabled = state === "starting";
    button.classList.toggle("is-starting", state === "starting");
  }

  private setupGameState(): void {
    void listen<{ state: "running" | "closed"; failed: boolean }>("game-state", ({ payload }) => {
      this.setGameState(payload.state);
      if (payload.failed) Toast.show(i18n.t("toast_launch_closed"), "error");
      // Kapanan oyunun kaydı kartlardaki hata işaretlerini günceller.
      if (payload.state === "closed") void this.refreshErrors();
    }).catch(() => {});
    const watch = () => { void invoke("watch_game").catch(() => {}); };
    window.addEventListener("focus", watch);
    watch();
  }

  /**
   * Preset'te görünen sıra yalnız düzendir; oyunun sırası buradan gelir. Girdi alfabetiktir:
   * aynı modlar, ekranda nasıl dizilirse dizilsin, her zaman aynı sırayı verir.
   */
  private gameOrder: { key: string; order: string[] } | null = null;

  private isPresetSelected(): boolean {
    const active = profileStore.getActiveProfile();
    return !!active && !active.isDefault;
  }

  private gameOrderKey(): string {
    return [...modStore.getActiveProfileMods()].sort().join("|");
  }

  /** Oyuna yazılacak liste: Default'ta ekrandaki sıra, preset'te hesaplanan sıra. */
  private async resolveGameList(): Promise<string[]> {
    if (!this.isPresetSelected()) return [...modStore.getActiveProfileMods()];
    const key = this.gameOrderKey();
    if (this.gameOrder?.key === key) return this.gameOrder.order;
    const ids = [...modStore.getActiveProfileMods()].sort();
    const { order } = await ModService.sortModsRimworld(ids, id => modStore.findMod(id));
    if (!sameList([...order].sort(), ids)) throw new Error("sort mismatch");
    this.gameOrder = { key, order };
    return order;
  }

  /** Preset değişince oyun sırasını arkada hazırlar, düğme ve ışıkları tazeler. */
  private async refreshGameOrder(): Promise<void> {
    const preset = this.isPresetSelected();
    this.updateOrderMode(preset);
    if (preset && this.gameOrder?.key !== this.gameOrderKey()) {
      try {
        await this.resolveGameList();
      } catch (err) {
        console.warn("Oyun sirasi hesaplanamadi:", err);
      }
      this.updateApplyButtonState();
      this.renderPresets(profileStore.getProfileNames());
    }
    modStore.setGameOrder(this.isPresetSelected() ? this.gameOrder?.order ?? [] : []);
  }

  /** Raf başlığı ve sıra seçeneği hangi sıranın görüldüğünü söyler. */
  private updateOrderMode(preset: boolean): void {
    const text = (el: Element | null, key: string) => {
      if (!el || el.getAttribute("data-i18n") === key) return;
      el.setAttribute("data-i18n", key);
      el.textContent = i18n.t(key);
    };
    const select = document.getElementById("active-sort") as HTMLSelectElement | null;
    text(document.getElementById("active-shelf-title"), preset ? "active_header_preset" : "active_header");
    text(select?.querySelector('option[value="load"]') ?? null, preset ? "shelf_sort_layout" : "shelf_sort_load");
    const option = select?.querySelector('option[value="game"]');
    if (preset && select && !option) {
      const added = new Option(i18n.t("shelf_sort_game"), "game");
      added.setAttribute("data-i18n", "shelf_sort_game");
      select.options[0].after(added);
    } else if (!preset && select && option) {
      if (select.value === "game") {
        select.value = "load";
        modStore.setShelfSort(true, "load");
      }
      option.remove();
    }
    const sort = document.getElementById("btn-sort") as HTMLButtonElement | null;
    if (sort) {
      sort.disabled = preset;
      sort.title = i18n.t(preset ? "btn_sort_preset" : "btn_sort");
      sort.setAttribute("data-i18n-title", preset ? "btn_sort_preset" : "btn_sort");
    }
  }

  /** Oyuna yazılacak liste oyundakinden farklı mı? KAYDET, BAŞLAT ve preset ışıkları buna bakar. */
  private isGamePending(): boolean {
    if (!this.gameHasCore) return true;
    const saved = profileStore.getSavedDefaultMods();
    if (!this.isPresetSelected()) return !sameList(modStore.getActiveProfileMods(), saved);
    const key = this.gameOrderKey();
    if (this.gameOrder?.key === key) return !sameList(this.gameOrder.order, saved);
    // Sıra henüz hesaplanıyor: şimdilik yalnız mod kümesine bakılır.
    return key !== [...saved].sort().join("|");
  }

  /** KAYDET yalnız oyuna yazılacak fark varken açıktır; ipucu nedenini söyler. */
  private updateApplyButtonState(): void {
    const btn = document.getElementById("btn-save-main") as HTMLButtonElement | null;
    if (btn) {
      const pending = this.isGamePending();
      const isDefault = profileStore.getActiveProfile()?.isDefault ?? true;
      btn.disabled = !pending;
      btn.title = i18n.t(
        !pending ? "save_clean_title" : isDefault ? "save_main_title" : "save_preset_title"
      );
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

      const firstLetter = presetName.charAt(0).toLocaleUpperCase(i18n.getCurrentLang());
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

      // Seçili preset ışığı — yeşil: oyunda bu liste var, sarı: henüz oyuna yazılmadı.
      // Default'un kaydedilmemiş taslağı başka preset seçiliyken de sarı görünür.
      const draft = !!profileData?.isDefault && profileStore.isDefaultDirty();
      if (activeProfileName === presetName || draft) {
        const synced = !draft && !this.isGamePending();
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
        ariaLabel = `${presetName} (${i18n.t(synced ? 'preset_in_use' : draft ? 'preset_modified' : 'preset_not_in_game')})`;
        if (activeProfileName === presetName) btn.classList.add('preset-active');
      }

      btn.setAttribute("aria-label", ariaLabel);

      btn.addEventListener("click", () => this.switchToProfile(presetName));

      // Sağ tık menüsü
      btn.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        this.showPresetContextMenu(e, presetName);
      });

      wrapper.appendChild(btn);
      container.appendChild(wrapper);
    });
  }

  /** Seçimi değiştirir. Preset zaten kayıtlıdır; Default'un taslağı bellekte kalır, dönünce yerindedir. */
  private switchToProfile(targetName: string): void {
    if (profileStore.getSelectedName() === targetName) return;
    const profile = profileStore.getProfiles().find(p => p.name === targetName);
    if (!profile) return;
    profileStore.selectProfile(profile.name);
    modStore.loadWorkspaceFromProfile(profile);
    this.updateProfileLabel(profile.name);
    this.updateApplyButtonState();
    this.renderPresets(profileStore.getProfileNames());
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
    menu.style.top = `${Math.min(e.clientY, window.innerHeight - 280)}px`;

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
          void this.showConfirmPopup(presetName);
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

  /** Dosyayı okuyan program sıraya uyar: preset'in düzeni değil, oyun sırası yazılır. */
  private async showExportModal(profileName: string): Promise<void> {
    const profile = profileStore.getProfiles().find(p => p.name === profileName);
    if (!profile) return;
    const path = settingsStore.getSettings().rimworld_config_path;
    const config = path ? await ModService.readModsConfig(path).catch(() => undefined) : undefined;
    const find = (id: string) => modStore.findMod(id);
    await showExportDialog(profile, async () => {
      const ids = [...profile.active_mods];
      const order = profile.isDefault ? ids : (await ModService.sortModsRimworld(ids.sort(), find)).order;
      return ModService.withCore(order, find);
    }, config);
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
      Toast.show(i18n.t("toast_renamed") + " " + val, "success");
    });
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") (overlay.querySelector("#rename-confirm") as HTMLButtonElement)?.click();
      if (e.key === "Escape") close();
    });
  }

  /** Geri alınamayan bir işten önce sorar; Esc ve İPTAL vazgeçer. */
  private confirm(title: string, message: string, yes: string): Promise<boolean> {
    return new Promise(resolve => {
      const overlay = document.createElement("div");
      overlay.className = "industrial-popup-overlay";
      overlay.innerHTML = `
        <div class="industrial-popup" role="dialog" aria-modal="true">
          <h3></h3>
          <p id="confirm-message" class="text-[11px] font-mono text-slate-400 mb-4"></p>
          <div class="industrial-popup-actions">
            <button type="button" class="btn-cancel" id="confirm-cancel">${i18n.t('popup_cancel')}</button>
            <button type="button" class="btn-confirm" id="confirm-yes"></button>
          </div>
        </div>`;
      overlay.querySelector("h3")!.textContent = title;
      overlay.querySelector("#confirm-message")!.textContent = message;
      const confirm = overlay.querySelector<HTMLButtonElement>("#confirm-yes")!;
      confirm.textContent = yes;
      const onKey = (e: KeyboardEvent) => {
        if (e.key !== "Escape") return;
        e.preventDefault();
        close(false);
      };
      const close = (answer: boolean) => {
        document.removeEventListener("keydown", onKey);
        overlay.remove();
        resolve(answer);
      };
      document.addEventListener("keydown", onKey);
      overlay.querySelector("#confirm-cancel")!.addEventListener("click", () => close(false));
      confirm.addEventListener("click", () => close(true));
      document.body.appendChild(overlay);
    });
  }

  /** IS-42 — Silme onayı; Default paket menüde hiç görünmez. Silme sonrası sıradaki paket seçilir. */
  private async showConfirmPopup(profileName: string): Promise<void> {
    const message = i18n.t('popup_delete_confirm').replace('{name}', profileName);
    if (!(await this.confirm(i18n.t('popup_delete_title'), message, i18n.t('popup_delete_yes')))) return;
    if (!profileStore.removeProfile(profileName)) {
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
    this.updateApplyButtonState();
    this.renderPresets(profileStore.getProfileNames());
    Toast.show(i18n.t("toast_preset_deleted") + " " + profileName, "info");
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
            <input type="text" id="preset-modal-name" autofocus placeholder="${i18n.t('preset_name_placeholder')}" />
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
          filters: [{ name: i18n.t('preset_import_filter'), extensions: ["rimui", "rml", "xml", "rws", "txt", "json", "rmod"] }]
        });
        if (typeof file !== "string") return;
        const { entries, groups } = await this.readListFile(file);
        if (entries.length === 0) {
          Toast.show(i18n.t('preset_import_empty'), "warning");
          return;
        }
        const { resolved, missing } = resolveImportEntries(entries, modStore.getMods());
        this.importState = { path: file, resolved, missing, groups };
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
        groups = mergeGroups([], this.importState.groups);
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

  private handleUndo(): void {
    this.stepHistory("undo");
  }

  private handleRedo(): void {
    this.stepHistory("redo");
  }

  /** Tarihçeden seçilen noktaya gider; eksi geri, artı ileri. */
  private jumpHistory(steps: number): void {
    const profile = profileStore.getActiveProfile();
    if (!profile) return;
    const direction = steps < 0 ? "undo" : "redo";
    let moved = 0;
    while (moved < Math.abs(steps) && profileStore[direction](profile.id || profile.name)) moved++;
    if (moved === 0) return;
    modStore.loadWorkspaceFromProfile(profile);
    modStore.refreshHealth();
    Toast.show(i18n.t("toast_history_jumped").replace("{n}", String(moved)), "info");
  }

  private stepHistory(direction: "undo" | "redo"): void {
    const profile = profileStore.getActiveProfile();
    if (!profile || !profileStore[direction](profile.id || profile.name)) {
      Toast.show(i18n.t(direction === "undo" ? "toast_undo_empty" : "toast_redo_empty"), "info");
      return;
    }
    modStore.loadWorkspaceFromProfile(profile);
    modStore.refreshHealth();
    Toast.show(i18n.t(direction === "undo" ? "toast_undone" : "toast_redone"), "info");
  }

  /** Undo/Redo butonlarının aktif/disabled durumunu günceller */
  private updateUndoRedoButtons(): void {
    const profile = profileStore.getActiveProfile();
    const undoBtn = document.getElementById("btn-undo") as HTMLButtonElement | null;
    const redoBtn = document.getElementById("btn-redo") as HTMLButtonElement | null;
    if (undoBtn) undoBtn.disabled = !profile || !profile.history || profile.history.length === 0;
    const historyBtn = document.getElementById("btn-history") as HTMLButtonElement | null;
    if (historyBtn) historyBtn.disabled = !profile?.history?.length && !profile?.redo_history?.length;
    if (redoBtn) redoBtn.disabled = !profile || !profile.redo_history || profile.redo_history.length === 0;
  }

  /**
   * Aktif listede eksik bağımlılıklar (eklenecek olanların kendi bağımlılıkları dahil).
   * `roots` verilirse yalnız o modlardan başlar.
   */
  private collectMissingDependencies(roots: string[] = modStore.getActiveProfileMods()): MissingDep[] {
    const found = new Map<string, MissingDep>();
    const queue = roots.map(id => modStore.findMod(id));
    const seen = new Set<ModMetadata>();
    while (queue.length > 0) {
      const m = queue.shift();
      if (!m || m.isDead || seen.has(m)) continue;
      seen.add(m);
      for (const d of modStore.getMissingDependencies(m)) {
        const key = d.installed ?? d.id;
        const entry = found.get(key) ?? { ...d, requiredBy: [] };
        entry.workshopId ??= d.workshopId;
        const by = m.name || m.package_id;
        if (!entry.requiredBy.includes(by)) entry.requiredBy.push(by);
        found.set(key, entry);
        if (d.installed) queue.push(modStore.findMod(d.installed));
      }
    }
    return [...found.values()];
  }

  /** Kütüphanede duran eksik bağımlılıkları ekler, sayısını döndürür. */
  private addInstalledDependencies(roots?: string[]): number {
    const ids = this.collectMissingDependencies(roots).flatMap(d => d.installed ?? []);
    if (ids.length > 0) modStore.addDependencies(ids, !this.isPresetSelected());
    return ids.length;
  }

  /** Karttaki "eksik" düğmesi: kütüphanedekiler hemen eklenir, kalanlar için indirme penceresi açılır. */
  private async handleAddDependencies(id: string): Promise<void> {
    const added = this.addInstalledDependencies([id]);
    if (added > 0) Toast.show(i18n.t("deps_added").replace("{n}", String(added)), "success");
    const absent = this.collectMissingDependencies([id]);
    if (absent.length > 0) await this.showMissingDepsDialog([id]);
  }

  /** SIRALA düğmesi: sıralar ve sonucu bildirir; listeye mod eklemez. */
  private async handleSortMods(): Promise<void> {
    if (this.isPresetSelected()) return;
    if (modStore.getActiveProfileMods().length === 0) {
      Toast.show(i18n.t("toast_no_active_mods"), "info");
      return;
    }
    const moved = await this.sortActiveMods();
    if (moved === null) Toast.show(i18n.t("toast_sorted_fail"), "warning");
    else if (moved === 0) Toast.show(i18n.t("toast_sorted_already"), "success");
    else Toast.show(i18n.t("toast_sorted").replace("{n}", String(moved)), "success");
  }

  /**
   * Aktif listeyi kurallara göre sıralar. Zaten doğru olan liste değişmez.
   * Yeri değişen mod sayısını, sıralanamadıysa `null` döndürür.
   */
  private async sortActiveMods(): Promise<number | null> {
    const before = [...modStore.getActiveProfileMods()];
    try {
      const { order } = await ModService.sortModsRimworld(before, id => modStore.findMod(id));
      const known = new Set(before);
      if (order.length !== before.length || !order.every(id => known.has(id))) return null;
      if (sameList(order, before)) return 0;
      modStore.replaceActiveMods(order, "sort");
      return diffLists(before, order).added.length;
    } catch (err) {
      console.warn("Siralama basarisiz:", err);
      return null;
    }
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
            <button type="button" class="btn-confirm" id="info-ok">${i18n.t('btn_ok')}</button>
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

  /** Ekrandaki sıranın bozduğu kurallar; birbiriyle çelişen kurallar sayılmaz. */
  private async findOrderIssues(): Promise<OrderIssue[]> {
    const activeIds = modStore.getActiveProfileMods();
    const metas = activeIds
      .map(id => modStore.findMod(id))
      .filter((m): m is ModMetadata => !!m);
    const activeSet = new Set(activeIds.map(normalizeModId));
    const index = new Map<string, number>();
    activeIds.forEach((id, i) => index.set(normalizeModId(id), i));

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
        before: isCoreModId(beforeId) ? "RimWorld" : modStore.findMod(beforeId)?.name || beforeId,
        pair: reason === "loadBefore" ? `${mid}|${beforeId}` : `${beforeId}|${mid}`,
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

    // Birbiriyle çelişen kurallar sıralamayla giderilemez; ihlal sayılmaz.
    const { ignored, beforeCore } = await ModService.sortModsRimworld(activeIds, id => modStore.findMod(id))
      .catch(() => ({ ignored: [] as [string, string][], beforeCore: [] as string[] }));
    // Oyunun kendisi listede görünmez: ondan önce yüklenmesi gereken mod başta olmalıdır.
    const early = new Set(beforeCore);
    const coreAt = activeIds.findIndex(id => !early.has(id));
    for (const m of metas) {
      const mi = index.get(normalizeModId(m.package_id));
      if (coreAt >= 0 && mi !== undefined && mi > coreAt && early.has(activeIds[mi])) pushIssue(m, CORE_PACKAGE_ID, "loadBefore");
    }
    const unsolvable = new Set(ignored.map(([before, after]) => `${before}|${after}`));
    return orderIssues.filter(o => !unsolvable.has(o.pair));
  }

  /** Aktif mod sıralamasının bağımlılık geçerliliğini kontrol eder */
  private async handleValidateSorting(): Promise<void> {
    const activeIds = modStore.getActiveProfileMods();
    if (activeIds.length === 0) {
      Toast.show(i18n.t('toast_no_active_mods'), "info");
      return;
    }

    const missing = this.collectMissingDependencies();
    // Preset'te oyun sırasını program kurar; elle düzeltilecek ihlal yoktur.
    const fixable = this.isPresetSelected() ? [] : await this.findOrderIssues();

    if (missing.length > 0) {
      if ((await this.showMissingDepsDialog()) === "add") this.addInstalledDependencies();
      return;
    }
    if (fixable.length > 0) {
      await this.showOrderIssuesDialog(fixable);
      return;
    }
    const conflicts = modStore.getActiveConflicts();
    if (conflicts.length > 0) {
      const name = (id: string) => modStore.findMod(id)?.name || id;
      await this.showInfoDialog(
        i18n.t("conflict_title"),
        conflicts.map(c => `${name(c.a)} ↔ ${name(c.b)}${c.note ? `: ${c.note}` : ""}`)
      );
      return;
    }
    Toast.show(i18n.t("toast_validated"), "success");
  }

  /**
   * Eksik bağımlılıklar: kütüphanedekiler eklenebilir, olmayanlar indirilebilir; hiçbiri sorulmadan
   * eklenmez. İndirilen modun kendi bağımlılığı varsa liste kendini yeniler.
   * "add" hepsini ekle, "skip" eklemeden devam et, "cancel" vazgeç demektir.
   */
  private showMissingDepsDialog(roots?: string[], forLaunch = false): Promise<"add" | "skip" | "cancel"> {
    return new Promise((resolve) => {
      const overlay = document.createElement("div");
      overlay.className = "industrial-popup-overlay";
      overlay.innerHTML = `
        <div class="industrial-popup w-[560px] max-w-[calc(100vw-48px)]" role="dialog" aria-modal="true">
          <h3></h3>
          <p class="dep-desc"></p>
          <div class="dep-list"></div>
          <div class="industrial-popup-actions">
            <button type="button" class="btn-cancel" id="vd-missing-close"></button>
            <button type="button" class="btn-cancel" id="vd-missing-skip"></button>
            <button type="button" class="btn-cancel" id="vd-missing-download"></button>
            <button type="button" class="btn-confirm" id="vd-missing-add"></button>
          </div>
        </div>`;
      const find = <T extends HTMLElement>(selector: string) => overlay.querySelector(selector) as T;
      const [closeBtn, skipBtn, downloadBtn, addBtn] =
        ["close", "skip", "download", "add"].map(n => find<HTMLButtonElement>(`#vd-missing-${n}`));
      const working = new Set<string>();
      const errors = new Map<string, string>();
      let open = true;

      const done = (choice: "add" | "skip" | "cancel" = "cancel") => {
        open = false;
        document.removeEventListener("keydown", onKey);
        overlay.remove();
        resolve(choice);
      };
      const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") done(); };

      const download = async (item: MissingDep) => {
        if (working.has(item.id)) return;
        working.add(item.id);
        errors.delete(item.id);
        render();
        try {
          const id = item.workshopId
            ?? await ModService.workshopResolve(item.name !== item.id ? "" : item.id, item.name)
              .catch(() => { throw new Error(i18n.t("validate_resolve_failed")); });
          await ModService.downloadMod(id);
          await this.refreshLibraryQuiet();
          const found = modStore.findMod(item.id);
          if (!found || found.isDead) errors.set(item.id, i18n.t("validate_installed_not_found"));
        } catch (err) {
          errors.set(item.id, err instanceof Error ? err.message : String(err));
        }
        working.delete(item.id);
        if (open) render();
      };

      const button = (label: string, className: string, onClick: () => void) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = className;
        b.textContent = label;
        b.addEventListener("click", onClick);
        return b;
      };

      const row = (item: MissingDep) => {
        const el = document.createElement("div");
        el.className = "dep-row";
        const info = document.createElement("div");
        info.className = "dep-info";
        const name = document.createElement("strong");
        name.textContent = item.name;
        const by = document.createElement("span");
        by.textContent = i18n.t("deps_required_by").replace("{mods}", item.requiredBy.join(", "));
        info.append(name, by);
        const error = errors.get(item.id);
        if (error) {
          const line = document.createElement("span");
          line.className = "dep-error";
          line.textContent = error;
          info.append(line);
        }
        el.append(info);

        const { installed } = item;
        const dlc = isDlcModId(item.id);
        if (!installed && !dlc) {
          const link = button("", "lib-icon", () => void openModPage(item.name, item.workshopId));
          link.innerHTML = LINK_ICON;
          link.title = i18n.t("open_mod_page");
          el.append(link);
        }
        if (installed) {
          el.append(button(i18n.t("deps_add_one"), "lib-act", () => {
            modStore.addDependencies([installed], !this.isPresetSelected());
            render();
          }));
        } else if (dlc) {
          const note = document.createElement("span");
          note.className = "dep-note";
          note.textContent = i18n.t("deps_dlc_note");
          el.append(note);
        } else {
          const busy = working.has(item.id);
          const b = button(i18n.t(busy ? "validate_downloading" : errors.has(item.id) ? "deps_retry" : "validate_download"), "lib-act", () => void download(item));
          b.disabled = busy;
          el.append(b);
        }
        return el;
      };

      const render = () => {
        const items = this.collectMissingDependencies(roots);
        const absent = items.filter(d => !d.installed && !isDlcModId(d.id));
        find(".dep-desc").textContent = items.length > 0
          ? i18n.t("validate_missing_desc").replace("{n}", String(items.length))
          : i18n.t("deps_all_ready");
        find(".dep-list").replaceChildren(...items.map(row));
        closeBtn.textContent = i18n.t(forLaunch ? "btn_cancel" : "validate_close");
        skipBtn.textContent = i18n.t(items.length > 0 ? "launch_without_deps" : "launch");
        skipBtn.hidden = !forLaunch;
        downloadBtn.textContent = i18n.t("deps_download_all");
        downloadBtn.hidden = absent.length < 2;
        downloadBtn.disabled = absent.every(d => working.has(d.id));
        downloadBtn.onclick = async () => { for (const d of absent) if (open) await download(d); };
        addBtn.textContent = i18n.t(forLaunch ? "launch_with_deps" : "deps_add_all");
        addBtn.hidden = !items.some(d => d.installed);
        // İndirme sürerken başlatmak yarım kalmış mod yükletir.
        addBtn.disabled = skipBtn.disabled = working.size > 0;
      };

      find("h3").textContent = i18n.t("validate_missing_title");
      document.addEventListener("keydown", onKey);
      closeBtn.addEventListener("click", () => done());
      skipBtn.addEventListener("click", () => done("skip"));
      addBtn.addEventListener("click", () => done("add"));
      overlay.addEventListener("click", (e) => { if (e.target === overlay) done(); });
      render();
      document.body.appendChild(overlay);
      (addBtn.hidden ? closeBtn : addBtn).focus();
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
      
      // Taslak atılmaz, geri alınabilir bir adım olarak oyundaki liste yüklenir.
      if (!(await this.readGameList())) {
        Toast.show(i18n.t("toast_config_read_failed"), "error");
        return;
      }
      if (this.isGamePending()) modStore.replaceActiveMods(profileStore.getSavedDefaultMods(), "game");
      Toast.show(i18n.t("toast_default_refreshed"), "success");
    });
  }

  private async setupUIListeners() {
    // İç scroll'lar dahil her kaydırmada preset hover etiketi gizlenir
    window.addEventListener("scroll", () => this.hidePresetHoverLabel(), true);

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

    document.addEventListener("add-dependencies", (e) => void this.handleAddDependencies((e as CustomEvent<string>).detail));

    // Default yenileme butonu
    this.setupDefaultRefreshButton();
    this.setupHistoryBridge();

    document.getElementById("btn-history")?.addEventListener("click", (e) => {
      const profile = profileStore.getActiveProfile();
      if (profile) toggleHistoryMenu(e.currentTarget as HTMLElement, profile, id => modStore.findMod(id)?.name ?? id, steps => this.jumpHistory(steps));
    });
    document.getElementById("btn-all-presets")?.addEventListener("click", () => this.togglePresetPanel());

    // Komut çubuğu menüleri (⋮)
    this.setupCommandMenus();

    // Komut merkezi araç butonları (undo/redo/sort/update/validate)
    document.getElementById("btn-undo")?.addEventListener("click", () => this.handleUndo());
    document.getElementById("btn-redo")?.addEventListener("click", () => this.handleRedo());
    document.getElementById("btn-sort")?.addEventListener("click", () => this.handleSortMods());
    document.getElementById("btn-update")?.addEventListener("click", () => void windowManager.open("steamcmd", "updates"));
    document.getElementById("btn-validate")?.addEventListener("click", () => this.handleValidateSorting());
    this.updateUndoRedoButtons();

    if (btnSaveMain) {
      btnSaveMain.addEventListener("click", () => {
        void this.handleApplyToGame();
      });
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

    btnLaunchGame?.addEventListener("click", () => { void this.handleLaunch(); });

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

    // Güncelleme kuruldu: kaydedilmemiş liste varsa önce sorulur, sonra yeniden başlatılır.
    void listen("restart-request", () => {
      void appWindow.setFocus().catch(() => {});
      void this.requestClose(appWindow, () => invoke<void>("restart_app"));
    });

    appWindow.onCloseRequested((event) => {
      if (this.closing) return;
      event.preventDefault();
      void this.requestClose(appWindow);
    }).catch((err) => {
      console.warn("[main.ts] onCloseRequested baglanamadi:", err);
    });

    this.updateApplyButtonState();
  }

  /** ⋮ menüsünün aç/kapa davranışı. */
  private setupCommandMenus(): void {
    const moreToggle = document.getElementById("btn-command-more");
    const moreMenu = document.getElementById("command-more-menu");

    const setOpen = (menu: HTMLElement | null, toggle: HTMLElement | null, open: boolean) => {
      if (!menu || !toggle) return;
      menu.classList.toggle("hidden", !open);
      toggle.setAttribute("aria-expanded", open ? "true" : "false");
    };
    const closeAll = () => {
      setOpen(moreMenu, moreToggle, false);
    };

    moreToggle?.addEventListener("click", (e) => {
      e.stopPropagation();
      const willOpen = !!moreMenu?.classList.contains("hidden");
      closeAll();
      setOpen(moreMenu, moreToggle, willOpen);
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

  /** Yalnız Default'un taslağı kaydedilmemiş olabilir; preset'ler her an kayıtlıdır. */
  private async requestClose(
    appWindow: ReturnType<typeof getCurrentWindow>,
    finish: () => Promise<void> = () => appWindow.close()
  ): Promise<void> {
    if (this.closing) return;
    if (profileStore.isDefaultDirty()) {
      this.switchToProfile(profileStore.getDefaultName());
      const decision = await this.showCloseConfirmDialog();
      if (decision === "cancel") return;
      if (decision === "save" && !(await this.handleApplyToGame())) return;
    }
    this.closing = true;
    await profileStore.flush().catch(err => console.warn("Profil yazimi bitmedi:", err));
    await finish();
  }

  /** Ayarlar penceresi geçmişi buradan okur ve temizletir; profili tek pencere yönetir. */
  private setupHistoryBridge(): void {
    const report = () => {
      const p = profileStore.getActiveProfile();
      if (p) void emit("history-info", { name: p.name, steps: p.history?.length ?? 0, redo: p.redo_history?.length ?? 0 });
    };
    void listen("history-info-request", report);
    void listen("history-clear", () => {
      const selected = profileStore.getSelectedName();
      if (selected) profileStore.clearHistory(selected);
      this.updateUndoRedoButtons();
      report();
    });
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

  private showCloseConfirmDialog(): Promise<"save" | "discard" | "cancel"> {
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
        descEl.textContent = i18n.t("popup_unsaved_exit_desc");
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

  /** "Geri al" düğmeli bildirim. */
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

    profileStore.cleanMissing(profile.name);
    this.reloadIfSelected(presetName);
    this.showUndoToast(i18n.t("toast_clean_count").replace("{n}", String(affected.length)), () => {
      if (!profileStore.undo(presetName)) return;
      this.reloadIfSelected(presetName);
      Toast.show(i18n.t("toast_clean_undone"), "success");
    });
  }

  /** Profil dışarıdan değiştiyse ve seçiliyse ekranı yeniler. */
  private reloadIfSelected(name: string): void {
    const profile = profileStore.getProfiles().find(p => p.name === name);
    if (profile && profileStore.getSelectedName() === name) {
      modStore.loadWorkspaceFromProfile(profile);
      modStore.refreshHealth();
    }
    this.renderPresets(profileStore.getProfileNames());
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
        filters: [{ name: i18n.t('preset_import_filter'), extensions: ["rimui", "rml", "xml", "rws", "txt", "json", "rmod"] }]
      });
    } catch (err: any) {
      Toast.show(`${i18n.t('preset_import_read_error')}: ${err?.message || err}`, "error");
      return;
    }
    if (typeof file !== "string") return;

    try {
      const { entries, groups } = await this.readListFile(file);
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
        historyType: "import"
      });
      profileStore.saveGroupsToProfile(presetName, mergeGroups(profile.groups ?? [], groups));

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
          <h3>${i18n.t('import_title')}</h3>
          <p id="import-target" class="text-xs text-slate-400 leading-relaxed mb-2"></p>
          <div class="consistency-counts">
            <div class="consistency-row">
              <span class="consistency-label">${i18n.t('import_matched')}</span>
              <span class="consistency-value" id="import-resolved"></span>
            </div>
            <div class="consistency-row">
              <span class="consistency-label">${i18n.t('import_new')}</span>
              <span class="consistency-value" id="import-additions"></span>
            </div>
            <div class="consistency-row">
              <span class="consistency-label">${i18n.t('import_missing')}</span>
              <span class="consistency-value" id="import-missing"></span>
            </div>
          </div>
          <p id="import-file" class="text-[10px] font-mono text-slate-400 mt-2 mb-0"></p>
          <div class="industrial-popup-actions">
            <button type="button" class="btn-cancel" id="import-cancel">${i18n.t('btn_cancel')}</button>
            <button type="button" class="btn-confirm" id="import-confirm">${i18n.t('import_confirm')}</button>
          </div>
        </div>`;
      document.body.appendChild(overlay);

      const targetEl = overlay.querySelector("#import-target");
      if (targetEl) targetEl.textContent = i18n.t("import_target").replace("{name}", presetName).replace("{n}", String(additions.length));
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
  enhanceSelects();
  new App();
  void getVersion().then((v) => {
    const brand = document.getElementById("app-brand");
    if (brand) brand.textContent = `RIMUI // v${v}`;
  });
  void offerUpdate();
});
