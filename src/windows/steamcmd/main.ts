import "../../styles.css";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { listen, emit } from "@tauri-apps/api/event";
import { openUrl } from "@tauri-apps/plugin-opener";
import { enhanceSelects } from "../../ui/select";
import { MODS_CACHE_KEY } from "../../store";
import { settingsStore } from "../../store/settingsStore";
import { ModService, WorkshopItem, WorkshopDetails } from "../../services/modService";
import { i18n } from "../../services/i18nService";
import { renderModDescription, modDescriptionToPlainText } from "../../utils/modDescription";
import { Toast } from "../../components/shared/Toast";

interface InstalledMod {
  id: string;
  name: string;
  author: string;
  version: string;
  dirPath: string;
  workshopId: string;
  targetVersion: string;
}

type QueueStatus = "queued" | "connecting" | "downloading" | "done" | "error" | "cancelled";

interface QueueItem extends WorkshopItem {
  status: QueueStatus;
  progress: number;
  error?: string;
  /** Kullanıcı iptal istedi: backend sonucu gelince yok sayılır. */
  cancelRequested?: boolean;
}

type DownloadMethod = "steamcmd" | "steam";

interface DownloadRunSummary {
  success: number;
  error: number;
  cancelled: number;
  failed: QueueItem[];
}

interface DownloadManagerHooks {
  /** Tek bir modu indirir. Abort edilirse sonuç yok sayılır. */
  download(id: string, signal: AbortSignal): Promise<void>;
  /** Kuyruk/durum rozetlerini yeniden çizer. */
  onChange(): void;
  /** Bir satır işlenmeye başladı (ilerleme çubuğunu sıfırlar). */
  onItemStart(item: QueueItem): void;
  /** Başarılı bir indirme bitti. */
  onCompleted(): void;
  /** Sıra bitti; özet kalıcı panelde gösterilir. */
  onFinished(summary: DownloadRunSummary): void;
}

/** İndirme yöntemi seçimi kullanıcı tarafından iptal edildi. */
class MethodCancelledError extends Error {}

/** localStorage'daki eşzamanlı indirme sayısı; yoksa/geçersizse varsayılan 3. */
function readConcurrencySetting(): number {
  const raw = (localStorage.getItem("scmd_concurrent_downloads") || "").trim();
  if (!raw) return 3;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.max(1, Math.min(100, Math.trunc(n))) : 3;
}

/**
 * Tek indirme yöneticisi (IS-49).
 *
 * Toplu indirme, tek güncelleme ve "hemen kur" aynı kuyruktan geçer.
 * - İptal: satır `cancelled` terminaline geçer, backend sonucu yok sayılır.
 * - `AbortController` yalnız UI kilidini bırakmak içindir; backend iptal
 *   yeteneği yoksa sonuç geldiğinde "İptal istendi" satırında kalır.
 * - Eşzamanlılık: yalnız SteamCMD yolunda N satır paralel işlenir; Steam
 *   istemcisi/native yolda tek uçuş korunur.
 */
class DownloadManager {
  public readonly queue: Map<string, QueueItem> = new Map();

  private hooks: DownloadManagerHooks;
  private activeJobs = new Map<string, AbortController>();
  private running = false;

  constructor(hooks: DownloadManagerHooks) {
    this.hooks = hooks;
  }

  public get isRunning(): boolean {
    return this.running;
  }

  public has(id: string): boolean {
    return this.queue.has(id);
  }

  /** Satır şu an indiriliyor mu (aktif controller'ı var mı). */
  public isActive(id: string): boolean {
    return this.activeJobs.has(id);
  }

  /** Yöntem SteamCMD ise ayarlı eşzamanlılık, aksi halde tek uçuş. */
  private effectiveConcurrency(): number {
    const method = localStorage.getItem("scmd_download_method") || "ask";
    if (method !== "steamcmd") return 1; // Steam istemcisi/native tek uçuş
    return readConcurrencySetting();
  }

  /** Satırı kuyruğa ekler. Hata/iptal satırı yeniden kuyruğa alınır. */
  public add(item: Omit<QueueItem, "status" | "progress">): boolean {
    const existing = this.queue.get(item.id);
    if (existing) {
      if (existing.status === "error" || existing.status === "cancelled") {
        existing.status = "queued";
        existing.progress = 0;
        existing.error = undefined;
        existing.cancelRequested = false;
        this.hooks.onChange();
      }
      return false;
    }
    this.queue.set(item.id, { ...item, status: "queued", progress: 0 });
    this.hooks.onChange();
    return true;
  }

  public remove(id: string): boolean {
    if (this.isActive(id)) return false;
    const removed = this.queue.delete(id);
    if (removed) this.hooks.onChange();
    return removed;
  }

  /** Kuyruğu boşaltır. Çalışan iş varken çağrılmaz (UI bunu engeller). */
  public clear(): boolean {
    if (this.running) return false;
    this.queue.clear();
    this.hooks.onChange();
    return true;
  }

  /** Verilen satırları (yoksa bekleyenleri) eşzamanlılık sınırı kadar paralel işler. */
  public async start(ids?: string[]): Promise<void> {
    if (this.running) return;

    const targets = (ids ?? [...this.queue.values()].filter((i) => i.status !== "done").map((i) => i.id)).filter((id) => {
      const item = this.queue.get(id);
      return !!item && item.status !== "done";
    });
    if (targets.length === 0) return;

    this.running = true;
    this.hooks.onChange();

    const summary: DownloadRunSummary = { success: 0, error: 0, cancelled: 0, failed: [] };
    const limit = this.effectiveConcurrency();
    let methodAborted = false;
    let aborted = false;
    let cursor = 0;

    // Sıradaki canlı satırı verir; tamamlanmışları atlar, bekleyen iptalleri işaretler.
    const nextId = (): string | null => {
      while (cursor < targets.length) {
        const id = targets[cursor++];
        const item = this.queue.get(id);
        if (!item) continue;
        if (item.status === "done") continue;
        if (item.status === "cancelled" || item.cancelRequested) {
          item.status = "cancelled";
          item.cancelRequested = true;
          if (!item.error) item.error = "İptal istendi.";
          summary.cancelled++;
          summary.failed.push(item);
          this.hooks.onChange();
          continue;
        }
        return id;
      }
      return null;
    };

    const worker = async (): Promise<void> => {
      while (!aborted) {
        const id = nextId();
        if (!id) return;
        const item = this.queue.get(id);
        if (!item) return;

        const controller = new AbortController();
        item.status = "connecting";
        item.progress = 0;
        item.error = undefined;
        item.cancelRequested = false;
        this.activeJobs.set(id, controller);
        this.hooks.onChange();
        this.hooks.onItemStart(item);

        try {
          await this.hooks.download(item.id, controller.signal);
          if (item.cancelRequested) {
            // Backend iptal edilemiyorsa dönen sonuç yok sayılır.
            item.status = "cancelled";
            item.error = "İptal istendi — indirme sonucu yok sayıldı.";
            summary.cancelled++;
            summary.failed.push(item);
          } else {
            item.status = "done";
            item.progress = 100;
            item.error = undefined;
            summary.success++;
            this.hooks.onCompleted();
          }
        } catch (err) {
          if (err instanceof MethodCancelledError) {
            // Yöntem seçimi iptal edildi: satır "Sırada" kalır, havuz durur.
            item.status = "queued";
            item.progress = 0;
            item.error = undefined;
            item.cancelRequested = false;
            methodAborted = true;
            aborted = true;
          } else if (item.cancelRequested) {
            item.status = "cancelled";
            item.error = "İptal istendi — indirme sonucu yok sayıldı.";
            summary.cancelled++;
            summary.failed.push(item);
          } else {
            item.status = "error";
            item.error = String(err).slice(0, 300);
            summary.error++;
            summary.failed.push(item);
          }
        } finally {
          this.activeJobs.delete(id);
        }
        this.hooks.onChange();
      }
    };

    const workerCount = Math.min(limit, targets.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));

    this.running = false;
    this.hooks.onChange();
    if (!methodAborted) this.hooks.onFinished(summary);
  }

  /** Tek satırı iptal eder; çalışan işin backend sonucu yok sayılır. */
  public cancel(id: string): boolean {
    const item = this.queue.get(id);
    if (!item) return false;
    if (item.status === "done") return false;
    item.cancelRequested = true;
    item.status = "cancelled";
    item.error = "İptal istendi.";
    this.activeJobs.get(id)?.abort();
    this.hooks.onChange();
    return true;
  }

  /** Çalışan işi ve sıradaki tüm bekleyen satırları iptal eder. */
  public stopAll(): void {
    let touched = false;
    for (const item of this.queue.values()) {
      const isActive = this.isActive(item.id);
      if (!isActive && item.status !== "queued") continue;
      item.cancelRequested = true;
      item.status = "cancelled";
      item.error = "İptal istendi.";
      touched = true;
    }
    if (touched) {
      for (const controller of this.activeJobs.values()) controller.abort();
      this.hooks.onChange();
    }
  }

  /** Tek satırı yeniden dener. */
  public async retry(id: string): Promise<void> {
    if (this.running) return;
    const item = this.queue.get(id);
    if (!item) return;
    item.status = "queued";
    item.progress = 0;
    item.error = undefined;
    item.cancelRequested = false;
    this.hooks.onChange();
    await this.start([id]);
  }
}

class SteamCmdApp {
  private installed: InstalledMod[] = [];
  private results: WorkshopItem[] = [];
  private downloads: DownloadManager;
  private searching = false;
  private installedLoading = false;
  private workshopIds = new Map<string, string>();
  /** Atölye ID → en yüksek RimWorld sürüm etiketi (ör. "1.6"); kalıcı önbellek. */
  private knownWorkshopVersions = new Map<string, string>();
  private updatesQuery = "";
  private versionsLoading = false;
  private page = 1;
  private lastQuery = "";
  /** Keşfet sekmesi ilk kez açıldığında boş aramayla varsayılan liste bir kez yüklensin. */
  private browseInitialized = false;
  private methodModalResolve: ((m: DownloadMethod | null) => void) | null = null;
  private methodModalReturnFocus: HTMLElement | null = null;
  private methodModalKeyHandler: ((e: KeyboardEvent) => void) | null = null;
  private repairPath: string | null = null;
  private clearLabel = "KUYRUĞU TEMİZLE";
  private detailId: string | null = null;
  /** Açılan mod detayları; kapatınca silinmez, 10 dk taze sayılır. */
  private detailCache = new Map<string, { detail: WorkshopDetails; at: number }>();
  /** Aynı mod için uçuştaki istek; eşzamanlı açılışlar tek ağ çağrısını bekler. */
  private detailPending = new Map<string, Promise<WorkshopDetails>>();
  private static readonly DETAIL_TTL_MS = 10 * 60 * 1000;
  /** Toplu güncelleme öncesi workshop ID çözümü sürüyor. */
  private preparing = false;
  private lightboxEl: HTMLElement | null = null;
  private lightboxImages: string[] = [];
  private lightboxIndex = 0;

  constructor() {
    this.downloads = new DownloadManager({
      download: (id, signal) => this.downloadWithMethod(id, signal),
      onChange: () => {
        this.renderQueue();
        this.updateBadge();
        this.updateRunControls();
        if (this.detailId) this.updateDetailQueueButton(this.detailId);
        // Güncelleme sekmesindeki satır düğmeleri de çalışma sırasında kilitlenir.
        if (!document.getElementById("tab-updates")?.classList.contains("hidden")) this.renderUpdates();
      },
      onItemStart: (item) => {
        // Yeni çalışma başlarken önceki özet paneli bayatlamasın.
        document.getElementById("queue-summary")?.classList.add("hidden");
        // Başka satır zaten çalışıyorsa çubuğu sıfırlama; ortalama korunur.
        const othersActive = [...this.downloads.queue.values()].some(
          (i) => i.id !== item.id && (i.status === "connecting" || i.status === "downloading")
        );
        if (!othersActive) {
          this.showProgressBar(true, `${i18n.t("scmd_st_connecting")} ${item.title || item.id}`, "connecting");
        }
      },
      onCompleted: () => this.onDownloaded(),
      onFinished: (summary) => this.renderSummary(summary)
    });

    this.setupTitleBar();
    this.setupTabs();
    this.setupListeners();
    void ModService.setDownloadConcurrency(this.readConcurrency());
    void this.checkSteamcmdHealth();
    this.loadWorkshopIds();
    this.loadKnownWorkshopVersions();
    void this.loadInstalled();
    this.setupProgressListener();
    i18n.applyI18n();
    this.updateSearchState();
    this.ensureBrowseLoaded();
    document.addEventListener("lang-changed", () => {
      i18n.applyI18n();
      this.renderAll();
      this.updateSearchState();
    });
    // Ayarlar penceresinden dil değişince Tauri olayıyla anında güncelle
    listen<{ lang: string }>("language-changed", (event) => {
      const lang = event.payload?.lang;
      if (lang && lang !== i18n.getCurrentLang()) i18n.setLanguage(lang);
    }).catch(() => {});
    // Diğer pencerelerde dil değişince bu pencereyi de güncelle (same-origin localStorage)
    window.addEventListener("storage", (e) => {
      if (e.key === "app_lang") i18n.setLanguage(e.newValue || "tr");
    });
  }

  /** Kuyruk görünümü DownloadManager'a bağlıdır (tek yönetici). */
  private get queue(): Map<string, QueueItem> {
    return this.downloads.queue;
  }

  /** İndirme ya da ID çözümü sürüyor: tüm girişler kilitli. */
  private get busy(): boolean {
    return this.downloads.isRunning || this.preparing;
  }

  /** localStorage'daki eşzamanlı indirme sayısı (1-100); yoksa/geçersizse 3. */
  private readConcurrency(): number {
    return readConcurrencySetting();
  }

  private setupTitleBar() {
    const appWindow = getCurrentWebviewWindow();
    document.getElementById("btn-window-min")?.addEventListener("click", () => appWindow.minimize());
    document.getElementById("btn-window-max")?.addEventListener("click", () => appWindow.toggleMaximize());
    document.getElementById("btn-window-close")?.addEventListener("click", () => appWindow.close());
  }

  private setupTabs() {
    document.querySelectorAll<HTMLElement>(".scmd-tab").forEach((btn) => {
      btn.addEventListener("click", () => {
        const tab = btn.dataset.tab;
        if (tab) this.switchTab(tab);
      });
    });
  }

  private switchTab(tab: string) {
    document.querySelectorAll(".scmd-tab").forEach((b) => b.classList.toggle("active", (b as HTMLElement).dataset.tab === tab));
    document.querySelectorAll<HTMLElement>(".scmd-panel").forEach((p) => {
      p.classList.toggle("hidden", p.id !== `tab-${tab}`);
    });
    if (tab === "browse") this.ensureBrowseLoaded();
    if (tab === "installed" || tab === "updates") {
      void this.loadInstalled().then(() => {
        if (tab === "installed") this.renderInstalled();
        else this.renderUpdates();
      });
    }
    if (tab === "queue") {
      this.renderQueue();
      this.updateRunControls();
    }
  }

  /** Keşfet sekmesi ilk kez açıldığında boş aramayla öne çıkanları getirir. */
  private ensureBrowseLoaded() {
    if (this.browseInitialized || this.searching || this.results.length > 0) return;
    this.browseInitialized = true;
    void this.search("", 1);
  }

  private setupListeners() {
    const searchInput = document.getElementById("ws-search") as HTMLInputElement | null;
    const searchBtn = document.getElementById("ws-search-btn");
    searchBtn?.addEventListener("click", () => void this.search(searchInput?.value || ""));
    searchInput?.addEventListener("input", () => this.updateSearchState());
    searchInput?.addEventListener("keydown", (e) => {
      if (e.key === "Enter") void this.search(searchInput.value);
    });
    // IS-51: bölüm/sıralama değişince sorgu boş olsa da varsayılan listeyi ara
    for (const id of ["ws-section", "ws-sort"]) {
      document.getElementById(id)?.addEventListener("change", () => {
        const q = (document.getElementById("ws-search") as HTMLInputElement | null)?.value.trim() || "";
        if (!this.searching) {
          this.page = 1;
          void this.search(q, 1);
        }
      });
    }
    document.getElementById("ws-prev")?.addEventListener("click", () => void this.prevPage());
    document.getElementById("ws-next")?.addEventListener("click", () => void this.nextPage());

    document.getElementById("btn-download-queue")?.addEventListener("click", () => void this.downloadQueue());
    document.getElementById("btn-clear-queue")?.addEventListener("click", () => {
      if (this.busy) {
        this.toast("Önce durdur: çalışan indirme varken kuyruk temizlenemez.", "warning");
        return;
      }
      this.downloads.clear();
      this.dismissSummary(true);
      this.renderQueue();
      this.updateBadge();
    });
    document.getElementById("btn-stop-queue")?.addEventListener("click", () => {
      this.downloads.stopAll();
      this.toast("İndirme durduruldu; iptal edilen satırlar 'İPTAL' olarak işaretlendi.", "info");
    });
    document.getElementById("btn-update-all")?.addEventListener("click", () => void this.updateAll());
    const updatesSearch = document.getElementById("updates-search") as HTMLInputElement | null;
    updatesSearch?.addEventListener("input", () => {
      this.updatesQuery = updatesSearch.value;
      this.renderUpdates();
    });
    document.getElementById("btn-resolve-ids")?.addEventListener("click", () => void this.resolveAllIds());
    document.getElementById("ws-detail-close")?.addEventListener("click", () => this.closeDetail());
    document.getElementById("method-steamcmd")?.addEventListener("click", () => this.chooseMethod("steamcmd"));
    document.getElementById("method-steam")?.addEventListener("click", () => void this.chooseSteamIfAvailable());
    document.getElementById("method-cancel")?.addEventListener("click", () => this.cancelMethod());
    document.querySelectorAll<HTMLElement>("[data-method-cancel]").forEach((el) =>
      el.addEventListener("click", () => this.cancelMethod())
    );
    document.getElementById("btn-repair-steamcmd")?.addEventListener("click", () => this.repairSteamcmdPath());
  }

  // --- İndirme yöntemi seçimi (IS-47) ---

  private getDownloadMethod(): DownloadMethod | null {
    const v = localStorage.getItem("scmd_download_method");
    return v === "steamcmd" || v === "steam" ? v : null;
  }

  /**
   * Yöntem belirlenmemişse seçim modalını açar; kullanıcıyı bekler.
   * Vazgeç/backdrop/Escape `null` döndürür ve indirme başlamaz.
   */
  private ensureMethod(signal?: AbortSignal): Promise<DownloadMethod | null> {
    const existing = this.getDownloadMethod();
    if (existing) return Promise.resolve(existing);

    const modal = document.getElementById("method-modal");
    const card = modal?.querySelector<HTMLElement>(".scmd-modal-card") ?? null;
    if (!modal) return Promise.resolve(null);

    this.methodModalReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    modal.classList.remove("hidden");
    this.methodModalKeyHandler = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        this.cancelMethod();
        return;
      }
      if (e.key === "Tab") this.trapFocus(e, card);
    };
    document.addEventListener("keydown", this.methodModalKeyHandler);
    modal.querySelector<HTMLButtonElement>("#method-steamcmd")?.focus();

    return new Promise<DownloadMethod | null>((resolve) => {
      this.methodModalResolve = resolve;
      // Satır iptali modal açıkken gelirse modal kapanır (satır `cancelled` olur).
      signal?.addEventListener(
        "abort",
        () => {
          if (this.methodModalResolve === resolve) this.cancelMethod();
        },
        { once: true }
      );
    });
  }

  private closeMethodModal(): void {
    document.getElementById("method-modal")?.classList.add("hidden");
    if (this.methodModalKeyHandler) {
      document.removeEventListener("keydown", this.methodModalKeyHandler);
      this.methodModalKeyHandler = null;
    }
    this.methodModalReturnFocus?.focus?.();
    this.methodModalReturnFocus = null;
  }

  private chooseMethod(m: DownloadMethod): void {
    localStorage.setItem("scmd_download_method", m);
    this.closeMethodModal();
    const resolve = this.methodModalResolve;
    this.methodModalResolve = null;
    resolve?.(m);
  }

  private cancelMethod(): void {
    this.closeMethodModal();
    const resolve = this.methodModalResolve;
    this.methodModalResolve = null;
    resolve?.(null);
  }

  /** Modal içinde Tab/Shift+Tab döngüsü (odak tuzağı). */
  private trapFocus(e: KeyboardEvent, container: HTMLElement | null) {
    if (!container) return;
    const focusables = [...container.querySelectorAll<HTMLElement>(
      'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
    )].filter((el) => el.offsetParent !== null);
    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const active = document.activeElement as HTMLElement | null;
    if (e.shiftKey) {
      if (active === first || !active || !container.contains(active)) {
        e.preventDefault();
        last.focus();
      }
    } else if (active === last || !active || !container.contains(active)) {
      e.preventDefault();
      first.focus();
    }
  }

  private async chooseSteamIfAvailable(): Promise<void> {
    const status = await ModService.steamNativeStatus().catch(() => null);
    if (!status) {
      this.toast("Steam durumu kontrol edilemedi.", "error");
      return;
    }
    if (!status.running) {
      this.toast("Steam açık değil. Steam'i başlatıp tekrar deneyin.", "error");
      return;
    }
    if (!status.rimworld) {
      this.toast("Steam hesabınızda RimWorld yok; Steam istemcisi indirmesi kullanılamaz. SteamCMD yöntemini kullanın.", "error");
      return;
    }
    this.chooseMethod("steam");
  }

  /** Seçili yönteme göre indirir; yöntem iptal edilirse MethodCancelledError. */
  private async downloadWithMethod(modId: string, signal: AbortSignal): Promise<void> {
    const method = await this.ensureMethod(signal);
    if (signal.aborted) throw new Error("İptal edildi.");
    if (!method) throw new MethodCancelledError("İndirme yöntemi seçilmedi.");
    if (method === "steam") {
      await ModService.steamDownloadMod(modId);
    } else {
      // İndirme öncesi: bozuk/eksik yolu çöz ve ayarlara işle (backend ensure akışını besler)
      await this.syncSteamcmdPath();
      if (signal.aborted) throw new Error("İptal edildi.");
      await ModService.downloadMod(modId);
      // Otomatik kurulduysa yeni yolu kalıcı yap
      void this.syncSteamcmdPath();
    }
  }

  /**
   * steamcmd_resolve ile yolu çözer; bulunan yol ayardan farklıysa ayarlara kalıcı yazar.
   * status "missing" ise dokunmaz — backend (ensure_steamcmd) gerekirse otomatik kurar.
   */
  private async syncSteamcmdPath(): Promise<void> {
    try {
      const settings = settingsStore.getSettings();
      const res = await ModService.steamcmdResolve(settings.steamcmd_path || "");
      if (res.status !== "missing" && res.path && res.path !== settings.steamcmd_path) {
        settingsStore.setSettings({ ...settingsStore.getSettings(), steamcmd_path: res.path });
        console.info("[SteamCMD] Yol çözüldü ve ayarlara yazıldı:", res.path);
      }
    } catch (err) {
      console.warn("[SteamCMD] Yol çözümleme başarısız (backend yine de deneyecek):", err);
    }
  }

  // --- SteamCMD tespit / onarım ---

  /** Ayarlı path bozuksa ama steamcmd cihazda varsa ONAR butonunu gösterir. */
  private async checkSteamcmdHealth(): Promise<void> {
    try {
      const { steamcmd_path } = settingsStore.getSettings();
      const res = await ModService.steamcmdResolve(steamcmd_path || "");
      if (res.status === "found_elsewhere" && res.path && res.path !== steamcmd_path) {
        this.repairPath = res.path;
        document.getElementById("btn-repair-steamcmd")?.classList.remove("hidden");
        console.info("[SteamCMD] Cihazda bulundu, onarılabilir:", res.path);
      } else {
        this.repairPath = null;
        document.getElementById("btn-repair-steamcmd")?.classList.add("hidden");
      }
    } catch (err) {
      console.warn("SteamCMD sağlık kontrolü başarısız:", err);
    }
  }

  private repairSteamcmdPath(): void {
    if (!this.repairPath) return;
    settingsStore.setSettings({ ...settingsStore.getSettings(), steamcmd_path: this.repairPath });
    console.info("[SteamCMD] Yol onarıldı:", this.repairPath);
    this.repairPath = null;
    document.getElementById("btn-repair-steamcmd")?.classList.add("hidden");
    this.toast("SteamCMD yolu onarıldı.", "success");
  }

  // --- Arama (IS-51) ---

  /** Arama sürerken ARA kilidi; boş sorgu serbest (öne çıkanlar listesi). */
  private updateSearchState(busy = this.searching) {
    const btn = document.getElementById("ws-search-btn") as HTMLButtonElement | null;
    const warn = document.getElementById("ws-search-warn");
    if (warn) warn.classList.add("hidden");
    if (btn) {
      btn.disabled = busy;
      btn.textContent = busy ? "..." : i18n.t("scmd_search_btn");
    }
  }

  private async search(query: string, targetPage = 1) {
    const q = query.trim();
    if (this.searching) return;
    if (query !== this.lastQuery) {
      this.page = 1;
      this.closeDetail(); // Yeni aramada eski detay panelini sıfırla
    }
    this.lastQuery = query;
    this.page = Math.max(1, targetPage);
    this.searching = true;
    this.updateSearchState(true);
    const resultsEl = document.getElementById("ws-results");
    if (resultsEl) resultsEl.innerHTML = `<div class="scmd-empty">${i18n.t("scmd_loading")}</div>`;
    const section = (document.getElementById("ws-section") as HTMLSelectElement | null)?.value || "readytouseitems";
    const sort = (document.getElementById("ws-sort") as HTMLSelectElement | null)?.value || "textsearch";
    try {
      this.results = await ModService.searchWorkshop(q, this.page, section, sort);
      this.renderResults();
    } catch (err) {
      if (resultsEl) resultsEl.innerHTML = `<div class="scmd-empty text-red-400">${i18n.t("scmd_error_scrape")}</div>`;
      console.error("Workshop arama hatası:", err);
    } finally {
      this.searching = false;
      this.updateSearchState();
      this.renderPagination();
    }
  }

  private async nextPage() {
    const input = document.getElementById("ws-search") as HTMLInputElement | null;
    const q = input?.value || "";
    if (this.searching) return;
    await this.search(q, this.page + 1);
    document.getElementById("ws-results")?.scrollTo({ top: 0 });
  }

  private async prevPage() {
    const input = document.getElementById("ws-search") as HTMLInputElement | null;
    const q = input?.value || "";
    if (this.searching) return;
    await this.search(q, Math.max(1, this.page - 1));
    document.getElementById("ws-results")?.scrollTo({ top: 0 });
  }

  private renderPagination() {
    const el = document.getElementById("ws-pagination");
    if (!el) return;
    const hasResults = this.results.length > 0;
    el.classList.toggle("hidden", !hasResults);
    const prev = document.getElementById("ws-prev") as HTMLButtonElement | null;
    const next = document.getElementById("ws-next") as HTMLButtonElement | null;
    const info = document.getElementById("ws-page-info");
    if (prev) prev.disabled = this.page <= 1;
    // Backend her sayfada en fazla 30 sonuç döndürür; 30'dan az geldiyse son sayfadayız
    if (next) next.disabled = this.results.length < 30;
    if (info) info.textContent = `${i18n.t("scmd_page")} ${this.page}`;
  }

  private renderResults() {
    const el = document.getElementById("ws-results");
    if (!el) return;
    if (this.results.length === 0) {
      el.innerHTML = `<div class="scmd-empty">${i18n.t("scmd_empty_results")}</div>`;
      this.renderPagination();
      return;
    }
    el.innerHTML = this.results
      .map((item) => {
        const inQueue = this.queue.has(item.id);
        const img = item.preview_url
          ? `<img src="${item.preview_url}" loading="lazy" />`
          : `<div class="ws-noimg">NO IMG</div>`;
        const ver = item.version
          ? `<span class="ws-ver-badge">v${this.escapeHtml(item.version)}</span>`
          : `<span class="ws-ver-badge na">—</span>`;
        return `
        <div class="ws-card" data-id="${item.id}">
          <div class="ws-card-img">${img}</div>
          <div class="ws-card-body">
            <div class="ws-card-title" title="${this.escapeAttr(item.title)}">${this.escapeHtml(item.title) || item.id}</div>
            <div class="ws-card-sub">
              ${ver}
              <span class="ws-card-author">${this.escapeHtml(item.author)}</span>
            </div>
            <div class="ws-card-actions">
              <button class="ws-btn ws-btn-detail" data-detail="${item.id}">${i18n.t("scmd_detail")}</button>
              <button class="ws-btn ws-btn-add ${inQueue ? "added" : ""}" data-add="${item.id}">${inQueue ? i18n.t("scmd_queued") : i18n.t("scmd_add_queue")}</button>
            </div>
          </div>
        </div>`;
      })
      .join("");
    el.querySelectorAll<HTMLElement>("[data-add]").forEach((b) =>
      b.addEventListener("click", (e) => {
        e.stopPropagation();
        this.addToQueue(b.dataset.add || "");
      })
    );
    el.querySelectorAll<HTMLElement>("[data-detail]").forEach((b) =>
      b.addEventListener("click", (e) => {
        e.stopPropagation();
        void this.showDetail(b.dataset.detail || "");
      })
    );
    // Kartın tamamına tıklanınca sağdaki detay paneli açılır
    el.querySelectorAll<HTMLElement>(".ws-card").forEach((card) =>
      card.addEventListener("click", () => {
        const id = card.dataset.id;
        if (id) void this.showDetail(id);
      })
    );
    this.renderPagination();
  }

  /**
   * Tek kuyruk ekleme komutu: kart ve detay aynı yolu kullanır (IS-51).
   * Eklenen satır hemen "KUYRUKTA" durumuna geçer.
   */
  private addToQueue(id: string, extra?: Partial<WorkshopItem>): boolean {
    if (!id) return false;
    const found = this.results.find((r) => r.id === id);
    const item: WorkshopItem = found ?? {
      id,
      title: extra?.title || id,
      author: extra?.author || "",
      preview_url: extra?.preview_url || "",
      version: extra?.version || ""
    };
    const added = this.downloads.add(item);
    this.renderResults();
    this.updateBadge();
    this.updateDetailQueueButton(id);
    return added;
  }

  private updateDetailQueueButton(id: string) {
    if (this.detailId !== id) return;
    const btn = document.getElementById("detail-queue") as HTMLButtonElement | null;
    if (!btn) return;
    const inQueue = this.queue.has(id);
    btn.classList.toggle("added", inQueue);
    btn.disabled = inQueue;
    btn.textContent = inQueue ? i18n.t("scmd_queued") : i18n.t("scmd_add_queue");
  }

  private updateBadge() {
    const badge = document.getElementById("queue-badge");
    if (badge) {
      const pending = [...this.queue.values()].filter((i) => i.status !== "done").length;
      badge.textContent = String(pending);
    }
  }

  private async showDetail(id: string) {
    this.closeLightbox();
    const aside = document.getElementById("ws-detail");
    const detailEl = document.getElementById("ws-detail-content");
    const footEl = document.getElementById("ws-detail-foot");
    if (!aside || !detailEl || !footEl) return;
    this.detailId = id;
    aside.classList.remove("hidden");
    const titleEl = document.getElementById("ws-detail-title");
    if (titleEl) titleEl.textContent = id;

    // Taze önbellek varsa ağa hiç gitme, paneli anında çiz.
    const cached = this.detailCache.get(id);
    if (cached && Date.now() - cached.at < SteamCmdApp.DETAIL_TTL_MS) {
      this.renderDetail(id, cached.detail);
      return;
    }

    detailEl.innerHTML = `<div class="scmd-empty">${i18n.t("scmd_detail_loading")}</div>`;
    footEl.innerHTML = "";
    try {
      let pending = this.detailPending.get(id);
      if (!pending) {
        pending = ModService.getWorkshopDetails(id);
        this.detailPending.set(id, pending);
        // Başarı da hata da olsa uçuş kaydını bırak; hata yutulmaz, asıl await yakalar.
        const cleanup = () => { this.detailPending.delete(id); };
        pending.then(cleanup, cleanup);
      }
      const d: WorkshopDetails = await pending;
      this.detailCache.set(id, { detail: d, at: Date.now() });
      if (this.detailId !== id) return; // Kullanıcı başka detaya geçti/panel kapandı
      this.renderDetail(id, d);
    } catch (err) {
      console.error("Detay hatası:", err);
      if (this.detailId !== id) return;
      detailEl.innerHTML = `<div class="scmd-empty text-red-400">${i18n.t("scmd_error_scrape")}</div>`;
      footEl.innerHTML = "";
    }
  }

  /** Detay panelini çizer; önbellekten ve ağdan gelen sonuç aynı yolu kullanır. */
  private renderDetail(id: string, d: WorkshopDetails): void {
    const detailEl = document.getElementById("ws-detail-content");
    const footEl = document.getElementById("ws-detail-foot");
    if (!detailEl || !footEl) return;
    this.detailId = id;
    const titleEl = document.getElementById("ws-detail-title");
    if (titleEl) titleEl.textContent = d.title || id;
    const images = [d.preview_url, ...d.screenshots].filter(Boolean);
    const gallery = images.length
      ? `<div class="ws-gallery">${images
          .map((src, i) => `<img src="${src}" class="${i === 0 ? "active" : ""}" data-shot="${i}" loading="lazy" />`)
          .join("")}</div>`
      : "";
    const verBadge = d.version
      ? `<span class="ws-ver-badge">v${this.escapeHtml(d.version)}</span>`
      : "";
    detailEl.innerHTML = `
        <div class="space-y-3">
          ${gallery}
          <div class="text-[10px] font-mono text-slate-500">
            ${this.escapeHtml(d.author)} · ID: ${d.id} ${verBadge}
          </div>
          <div class="grid grid-cols-4 gap-2 text-center">
            <div class="ws-stat"><b>${d.score.toFixed(1)}</b><span>${i18n.t("scmd_rating")}</span></div>
            <div class="ws-stat"><b>${this.fmt(d.subscriptions)}</b><span>${i18n.t("scmd_subscriptions")}</span></div>
            <div class="ws-stat"><b>${this.fmtSize(d.file_size)}</b><span>${i18n.t("scmd_size")}</span></div>
            <div class="ws-stat"><b>${this.fmtDate(d.time_updated)}</b><span>${i18n.t("scmd_updated")}</span></div>
          </div>
          <div class="ws-desc"></div>
        </div>`;
    const descEl = detailEl.querySelector(".ws-desc") as HTMLElement | null;
    if (descEl) {
      if (d.description && d.description.trim()) descEl.appendChild(renderModDescription(d.description));
      else descEl.textContent = i18n.t("scmd_no_desc");
    }
    const inQueue = this.queue.has(id);
    footEl.innerHTML = `
        <div class="flex gap-2">
          <button id="detail-translate" class="ws-btn flex-1">${i18n.t("scmd_translate")}</button>
          <button id="detail-open" class="ws-btn">${i18n.t("scmd_open_workshop")}</button>
        </div>
        <div class="flex gap-2">
          <button id="detail-queue" class="ws-btn ws-btn-add flex-1 ${inQueue ? "added" : ""}" ${inQueue ? "disabled" : ""}>${inQueue ? i18n.t("scmd_queued") : i18n.t("scmd_add_queue")}</button>
          <button id="detail-install" class="ws-btn ws-btn-primary flex-1">${i18n.t("scmd_install_now")}</button>
        </div>`;
    footEl.querySelector("#detail-queue")?.addEventListener("click", () => {
      this.addToQueue(id, {
        title: d.title,
        author: d.author,
        preview_url: d.preview_url,
        version: d.version
      });
    });
    footEl.querySelector("#detail-install")?.addEventListener("click", async () => {
      if (this.busy) {
        this.toast("İndirme sürüyor; bitmesini bekleyin.", "warning");
        return;
      }
      this.addToQueue(id, {
        title: d.title,
        author: d.author,
        preview_url: d.preview_url,
        version: d.version
      });
      await this.downloads.start([id]);
    });
    footEl.querySelector("#detail-open")?.addEventListener("click", () => {
      openUrl(`https://steamcommunity.com/sharedfiles/filedetails/?id=${id}`).catch(() => {});
    });
    // ÇEVİR: dili otomatik algılar; backend başarısızsa tarayıcıda Google Translate açılır
    const translateBtn = footEl.querySelector("#detail-translate") as HTMLElement | null;
    let showingTranslation = false;
    const renderOriginal = () => {
      if (!descEl) return;
      descEl.textContent = "";
      if (d.description?.trim()) descEl.appendChild(renderModDescription(d.description));
      else descEl.textContent = i18n.t("scmd_no_desc");
    };
    translateBtn?.addEventListener("click", async () => {
      if (!descEl || !translateBtn) return;
      if (showingTranslation) {
        showingTranslation = false;
        renderOriginal();
        translateBtn.textContent = i18n.t("scmd_translate");
        return;
      }
      translateBtn.textContent = i18n.t("scmd_translating");
      try {
        const target = i18n.getCurrentLang() || "tr";
        const source = modDescriptionToPlainText(d.description || d.title || "");
        const out = await ModService.translateText(source, target);
        descEl.textContent = "";
        descEl.appendChild(renderModDescription(out));
        showingTranslation = true;
        translateBtn.textContent = i18n.t("scmd_show_original");
      } catch (err) {
        console.error("Çeviri hatası:", err);
        showingTranslation = false;
        renderOriginal();
        translateBtn.textContent = i18n.t("scmd_translate");
      }
    });
    detailEl.querySelectorAll<HTMLElement>("[data-shot]").forEach((img) => {
      img.addEventListener("click", () => this.openLightbox(images, Number(img.dataset.shot || 0)));
    });
  }

  private renderQueue() {
    const el = document.getElementById("queue-list");
    if (!el) return;
    if (this.queue.size === 0) {
      el.innerHTML = `<div class="scmd-empty">${i18n.t("scmd_empty_queue")}</div>`;
      return;
    }
    el.innerHTML = [...this.queue.values()]
      .map((item, i) => {
        const busy = item.status === "connecting" || item.status === "downloading";
        const active = this.downloads.isActive(item.id);
        const canRetry = item.status === "error" || item.status === "cancelled";
        const action = active
          ? `<button class="ws-btn ws-btn-danger" data-cancel="${item.id}">İPTAL</button>`
          : canRetry
            ? `<button class="ws-btn ws-btn-primary" data-retry="${item.id}">TEKRAR DENE</button>`
            : "";
        const rmBtn = active ? "" : `<button class="ws-btn ws-btn-danger" data-rm="${item.id}" title="Kuyruktan çıkar">✕</button>`;
        return `
        <div class="ws-queue-row">
          <span class="ws-queue-idx">${i + 1}</span>
          ${item.preview_url ? `<img src="${item.preview_url}" />` : ""}
          <div class="flex-1 min-w-0">
            <div class="ws-card-title truncate">${this.escapeHtml(item.title) || item.id}</div>
            <div class="ws-card-author">${item.id}${busy ? ` · %${Math.round(item.progress)}` : ""}</div>
            ${item.error ? `<div class="ws-queue-err" title="${this.escapeAttr(item.error)}">${this.escapeHtml(item.error)}</div>` : ""}
          </div>
          ${this.statusLabel(item)}
          ${action}
          ${rmBtn}
        </div>`;
      })
      .join("");
    el.querySelectorAll<HTMLElement>("[data-rm]").forEach((b) =>
      b.addEventListener("click", () => {
        this.downloads.remove(b.dataset.rm || "");
        this.renderQueue();
        this.updateBadge();
        this.updateRunControls();
      })
    );
    el.querySelectorAll<HTMLElement>("[data-cancel]").forEach((b) =>
      b.addEventListener("click", () => {
        this.downloads.cancel(b.dataset.cancel || "");
      })
    );
    el.querySelectorAll<HTMLElement>("[data-retry]").forEach((b) =>
      b.addEventListener("click", () => {
        void this.downloads.retry(b.dataset.retry || "");
      })
    );
  }

  private statusLabel(item: QueueItem): string {
    const cls = `scmd-status st-${item.status}`;
    switch (item.status) {
      case "queued": return `<span class="${cls}">${i18n.t("scmd_st_queued")}</span>`;
      case "connecting": return `<span class="${cls}">${i18n.t("scmd_st_connecting")}</span>`;
      case "downloading": return `<span class="${cls}">${i18n.t("scmd_st_downloading")} %${Math.round(item.progress)}</span>`;
      case "done": return `<span class="${cls}">${i18n.t("scmd_st_done")}</span>`;
      case "error": return `<span class="${cls}">${i18n.t("scmd_st_error")}</span>`;
      case "cancelled": return `<span class="scmd-status text-slate-300 border border-slate-700">İPTAL</span>`;
    }
  }

  /** Çalışma durumuna göre düğme kilitleri (IS-49). */
  private updateRunControls() {
    const running = this.busy;
    const downloadBtn = document.getElementById("btn-download-queue") as HTMLButtonElement | null;
    if (downloadBtn) downloadBtn.disabled = running;
    const updateAllBtn = document.getElementById("btn-update-all") as HTMLButtonElement | null;
    if (updateAllBtn) updateAllBtn.disabled = running;
    const clearBtn = document.getElementById("btn-clear-queue") as HTMLButtonElement | null;
    if (clearBtn) {
      clearBtn.disabled = running;
      clearBtn.title = running ? "Önce durdur" : "";
      if (!clearBtn.dataset.label) clearBtn.dataset.label = clearBtn.textContent || this.clearLabel;
      clearBtn.textContent = running ? "ÖNCE DURDUR" : clearBtn.dataset.label;
    }
    const stopBtn = document.getElementById("btn-stop-queue");
    stopBtn?.classList.toggle("hidden", !running);
  }

  private async downloadQueue() {
    if (this.busy) return;
    const pending = [...this.queue.values()].filter((i) => i.status !== "done");
    if (pending.length === 0) {
      this.toast(i18n.t("scmd_empty_queue"), "info");
      return;
    }
    this.dismissSummary(false);
    await this.downloads.start();
  }

  private closeDetail() {
    this.closeLightbox();
    this.detailId = null;
    document.getElementById("ws-detail")?.classList.add("hidden");
    const titleEl = document.getElementById("ws-detail-title");
    if (titleEl) titleEl.textContent = "";
    const content = document.getElementById("ws-detail-content");
    if (content) content.innerHTML = "";
    const foot = document.getElementById("ws-detail-foot");
    if (foot) foot.innerHTML = "";
  }

  private openLightbox(images: string[], index: number): void {
    if (images.length === 0) return;
    this.closeLightbox();
    this.lightboxImages = images;
    this.lightboxIndex = Math.max(0, Math.min(index, images.length - 1));
    const overlay = document.createElement("div");
    overlay.id = "ws-lightbox";
    overlay.className = "ws-lightbox";
    overlay.setAttribute("role", "dialog");
    overlay.setAttribute("aria-modal", "true");
    overlay.innerHTML = `
      <button type="button" class="ws-lightbox-close" aria-label="Kapat">×</button>
      <button type="button" class="ws-lightbox-nav prev" aria-label="Önceki">‹</button>
      <img class="ws-lightbox-img" alt="" />
      <button type="button" class="ws-lightbox-nav next" aria-label="Sonraki">›</button>
      <div class="ws-lightbox-count"></div>`;
    document.body.appendChild(overlay);
    this.lightboxEl = overlay;
    const img = overlay.querySelector(".ws-lightbox-img") as HTMLImageElement;
    img.draggable = false;
    let zoom = 1;
    let panX = 0;
    let panY = 0;
    const apply = () => {
      img.style.transform = `translate(${panX}px, ${panY}px) scale(${zoom})`;
      img.style.cursor = zoom > 1 ? "grab" : "zoom-in";
    };
    img.src = this.lightboxImages[this.lightboxIndex];
    img.onerror = () => this.closeLightbox();
    const count = overlay.querySelector(".ws-lightbox-count") as HTMLElement;
    count.textContent = `${this.lightboxIndex + 1} / ${this.lightboxImages.length}`;
    const show = (i: number) => {
      this.lightboxIndex = (i + this.lightboxImages.length) % this.lightboxImages.length;
      img.src = this.lightboxImages[this.lightboxIndex];
      count.textContent = `${this.lightboxIndex + 1} / ${this.lightboxImages.length}`;
      zoom = 1;
      panX = 0;
      panY = 0;
      apply();
    };
    apply();
    // Tekerlek: imleç konumundan bağımsız merkezî yakınlaştırma, 1x–6x.
    overlay.addEventListener("wheel", (e) => {
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.15 : 0.87;
      zoom = Math.max(1, Math.min(6, zoom * factor));
      if (zoom === 1) { panX = 0; panY = 0; }
      apply();
    }, { passive: false });
    // Sürükleme yalnız zoom>1 iken kaydırır.
    let dragging = false;
    let startX = 0, startY = 0, baseX = 0, baseY = 0;
    img.addEventListener("pointerdown", (e) => {
      if (zoom <= 1) return;
      dragging = true;
      startX = e.clientX; startY = e.clientY; baseX = panX; baseY = panY;
      img.setPointerCapture(e.pointerId);
      img.style.cursor = "grabbing";
    });
    img.addEventListener("pointermove", (e) => {
      if (!dragging) return;
      panX = baseX + (e.clientX - startX);
      panY = baseY + (e.clientY - startY);
      apply();
    });
    const endDrag = () => { dragging = false; img.style.cursor = zoom > 1 ? "grab" : "zoom-in"; };
    img.addEventListener("pointerup", endDrag);
    img.addEventListener("pointercancel", endDrag);
    img.addEventListener("dblclick", () => { zoom = 1; panX = 0; panY = 0; apply(); });
    overlay.querySelector(".ws-lightbox-close")?.addEventListener("click", () => this.closeLightbox());
    overlay.querySelector(".ws-lightbox-nav.prev")?.addEventListener("click", () => show(this.lightboxIndex - 1));
    overlay.querySelector(".ws-lightbox-nav.next")?.addEventListener("click", () => show(this.lightboxIndex + 1));
    overlay.addEventListener("click", (e) => { if (e.target === overlay) this.closeLightbox(); });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.preventDefault(); this.closeLightbox(); }
      else if (e.key === "ArrowLeft") { e.preventDefault(); show(this.lightboxIndex - 1); }
      else if (e.key === "ArrowRight") { e.preventDefault(); show(this.lightboxIndex + 1); }
    };
    document.addEventListener("keydown", onKey);
    overlay.dataset.keyHandler = "1";
    (overlay as any).__onKey = onKey;
  }

  private closeLightbox(): void {
    if (!this.lightboxEl) return;
    const onKey = (this.lightboxEl as any).__onKey as ((e: KeyboardEvent) => void) | undefined;
    if (onKey) document.removeEventListener("keydown", onKey);
    this.lightboxEl.remove();
    this.lightboxEl = null;
    this.lightboxImages = [];
  }

  /** Kurulu bir modu kuyruğa satır olarak ekler (güncelleme akışı). */
  private enqueueUpdateItem(workshopId: string, m: InstalledMod) {
    this.downloads.add({
      id: workshopId,
      title: m.name,
      author: m.author,
      preview_url: "",
      version: m.version
    });
  }

  private async updateAll() {
    if (this.busy) return;
    if (this.installed.length === 0) {
      this.toast(i18n.t("scmd_no_installed"), "info");
      return;
    }
    this.preparing = true;
    this.updateRunControls();
    try {
      await this.syncSteamcmdPath();
      const numericIds: string[] = [];
      for (const m of this.installed) {
        this.showProgressBar(true, `Çözülüyor: ${m.name}`, "connecting");
        const wid = await this.resolveWorkshop(m);
        numericIds.push(wid);
        this.enqueueUpdateItem(wid, m);
      }
      this.preparing = false;
      this.updateRunControls();
      await this.downloads.start(numericIds);
    } catch (err) {
      this.toast(`Güncelleme başlatılamadı: ${err}`, "error");
      this.showProgressBar(true, `HATA: ${String(err)}`, "error");
    } finally {
      this.preparing = false;
      this.updateRunControls();
    }
  }

  private async resolveWorkshop(m: InstalledMod): Promise<string> {
    const key = m.id.toLowerCase();
    const cached = this.workshopIds.get(key);
    if (cached) return cached;
    const wid = await ModService.workshopResolve(m.id, m.name);
    this.workshopIds.set(key, wid);
    this.saveWorkshopIds();
    return wid;
  }

  private async resolveAllIds() {
    const btn = document.getElementById("btn-resolve-ids") as HTMLButtonElement | null;
    if (!btn || btn.disabled) return;
    btn.disabled = true;
    try {
      for (const m of this.installed) {
        const key = m.id.toLowerCase();
        if (this.workshopIds.has(key)) continue;
        this.showProgressBar(true, `${i18n.t("scmd_resolving")} ${m.name}`);
        try {
          await this.resolveWorkshop(m);
        } catch (err) {
          console.warn(`ID çözülemedi ${m.id}:`, err);
        }
        this.showProgressBar(false, "");
        this.renderInstalled();
      }
    } finally {
      btn.disabled = false;
      this.showProgressBar(false, "");
      this.renderInstalled();
    }
  }

  private async updateMod(m: InstalledMod) {
    if (this.busy) {
      this.toast("İndirme sürüyor; tek satır güncellemesi için önce bitmesini bekleyin.", "warning");
      return;
    }
    try {
      const wid = await this.resolveWorkshop(m);
      this.enqueueUpdateItem(wid, m);
      await this.downloads.start([wid]);
    } catch (err) {
      this.toast(`${m.name}: ${err}`, "error");
    }
  }

  private onDownloaded() {
    // Yeni indirilen modları Kurulu listesine yansıt
    void this.loadInstalled();
    // Ana pencereye haber ver → kütüphane arka planda sessizce tazelenir
    emit("mods-library-changed", {}).catch(() => {});
  }

  private async loadInstalled() {
    this.installedLoading = true;
    this.renderInstalled();
    try {
      const { rimworld_mods_path, db_path } = settingsStore.getSettings();
      if (rimworld_mods_path) {
        const storeMods = await ModService.scanMods(rimworld_mods_path, db_path);
        this.installed = (storeMods as any[])
          .map((m) => {
            const dirPath = m.dir_path || "";
            const folder = dirPath.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || "";
            const dirWid = /^\d+$/.test(folder) ? folder : "";
            const wid = dirWid || this.workshopIds.get(String(m.package_id).toLowerCase()) || "";
            return {
              id: m.package_id,
              name: m.name || m.package_id,
              author: m.author || "",
              version: m.version || "",
              dirPath,
              workshopId: wid,
              targetVersion: this.knownWorkshopVersions.get(wid) || ""
            };
          })
          .filter((m) => !!m.id);
      } else {
        // Yol ayarlı değilse localStorage önbelleğine düş
        const cached = localStorage.getItem(MODS_CACHE_KEY);
        if (cached) {
          this.installed = (JSON.parse(cached) as any[])
            .map((m) => {
              const dirPath = m.dir_path || "";
              const folder = dirPath.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || "";
              const dirWid = /^\d+$/.test(folder) ? folder : "";
              const wid = dirWid || this.workshopIds.get(String(m.package_id).toLowerCase()) || "";
              return {
                id: m.package_id,
                name: m.name || m.package_id,
                author: m.author || "",
                version: m.version || "",
                dirPath,
                workshopId: wid,
                targetVersion: this.knownWorkshopVersions.get(wid) || ""
              };
            })
            .filter((m) => !!m.id);
        }
      }
    } catch (e) {
      console.error("Modlar yüklenirken hata:", e);
    } finally {
      this.installedLoading = false;
      this.renderInstalled();
      this.renderUpdates();
      void this.loadTargetVersions();
    }
  }

  private loadWorkshopIds() {
    try {
      const raw = localStorage.getItem("rimwordl_workshop_ids");
      if (raw) this.workshopIds = new Map(Object.entries(JSON.parse(raw)));
    } catch (e) {
      console.error("Workshop ID önbelleği okunamadı:", e);
    }
  }

  private saveWorkshopIds() {
    try {
      localStorage.setItem("rimwordl_workshop_ids", JSON.stringify(Object.fromEntries(this.workshopIds)));
    } catch (e) {
      console.error("Workshop ID önbelleği kaydedilemedi:", e);
    }
  }

  private loadKnownWorkshopVersions() {
    try {
      const raw = localStorage.getItem("rimui_scmd_workshop_versions");
      if (raw) this.knownWorkshopVersions = new Map(Object.entries(JSON.parse(raw)));
    } catch (e) {
      console.error("Atölye sürüm önbelleği okunamadı:", e);
    }
  }

  /** Kurulu modların atölye hedef sürüm etiketlerini toplu çeker ve satırlara yazar. */
  private async loadTargetVersions(): Promise<void> {
    if (this.versionsLoading) return;
    const ids = [...new Set(this.installed.map(m => m.workshopId).filter(Boolean))];
    if (ids.length === 0) return;
    this.versionsLoading = true;
    this.renderUpdates();
    try {
      const missing = ids.filter(id => !this.knownWorkshopVersions.has(id));
      if (missing.length > 0) {
        const fetched = await ModService.workshopVersions(missing);
        for (const [id, v] of Object.entries(fetched)) {
          if (v) this.knownWorkshopVersions.set(id, v);
        }
        try {
          localStorage.setItem("rimui_scmd_workshop_versions", JSON.stringify(Object.fromEntries(this.knownWorkshopVersions)));
        } catch { /* önbellek yazılamazsa yok say */ }
      }
      for (const m of this.installed) {
        m.targetVersion = this.knownWorkshopVersions.get(m.workshopId) || "";
      }
    } catch (e) {
      console.warn("[SteamCMD] atölye sürümleri alınamadı:", e);
    } finally {
      this.versionsLoading = false;
      this.renderUpdates();
    }
  }

  private renderInstalled() {
    const el = document.getElementById("installed-list");
    if (!el) return;
    if (this.installedLoading) {
      el.innerHTML = `<div class="scmd-empty">${i18n.t("scmd_loading_installed")}</div>`;
      return;
    }
    if (this.installed.length === 0) {
      el.innerHTML = `<div class="scmd-empty">${i18n.t("scmd_no_installed")}</div>`;
      return;
    }
    el.innerHTML = this.installed
      .map(
        (m) => {
          const wid = this.workshopIds.get(m.id.toLowerCase());
          return `
        <div class="ws-queue-row">
          <div class="flex-1 min-w-0">
            <div class="ws-card-title truncate">${this.escapeHtml(m.name)}</div>
            <div class="ws-card-author">${m.id}${wid ? ` → <span class="text-emerald-400">${wid}</span>` : ""}${m.version ? " · v" + this.escapeHtml(m.version) : ""}</div>
          </div>
          ${wid ? `<span class="scmd-status ok">${i18n.t("scmd_downloaded")}</span>` : ""}
        </div>`;
        }
      )
      .join("");
  }

  private renderUpdates() {
    const el = document.getElementById("updates-list");
    if (!el) return;
    if (this.installed.length === 0) {
      el.innerHTML = `<div class="scmd-empty">${i18n.t("scmd_no_installed")}</div>`;
      return;
    }
    const q = this.updatesQuery.trim().toLowerCase();
    const rows = this.installed.filter((m) => !q || [m.name, m.id, m.version, m.targetVersion, m.workshopId].some((v) => (v || "").toLowerCase().includes(q)));
    if (rows.length === 0) {
      el.innerHTML = `<div class="scmd-empty">Eşleşen mod yok.</div>`;
      return;
    }
    const running = this.busy;
    el.innerHTML = rows
      .map(
        (m) => {
          const wid = m.workshopId;
          return `
        <div class="ws-queue-row">
          <div class="flex-1 min-w-0">
            <div class="ws-card-title truncate">${this.escapeHtml(m.name)}</div>
            <div class="ws-card-author">${this.escapeHtml(m.id)}${wid ? ` → <span class="text-emerald-400">${this.escapeHtml(wid)}</span>` : ""}</div>
            <div class="flex flex-wrap gap-x-3 gap-y-1 mt-1 text-[10px] font-mono">
              <span class="text-slate-500">Mevcut: <span class="text-slate-300">${m.version ? "v" + this.escapeHtml(m.version) : "—"}</span></span>
              <span class="text-slate-500">Hedef: <span class="text-rust-light">${m.targetVersion ? "RimWorld " + this.escapeHtml(m.targetVersion) : (this.versionsLoading ? "yükleniyor..." : "—")}</span></span>
            </div>
          </div>
          <button class="ws-btn ws-btn-primary" data-upd="${this.escapeAttr(m.id)}" ${running ? "disabled" : ""}>${i18n.t("scmd_update")}</button>
        </div>`;
        }
      )
      .join("");
    el.querySelectorAll<HTMLElement>("[data-upd]").forEach((b) =>
      b.addEventListener("click", () => {
        const m = this.installed.find((x) => x.id === b.dataset.upd);
        if (m) void this.updateMod(m);
      })
    );
  }

  private renderAll() {
    this.renderResults();
    this.renderQueue();
    this.renderInstalled();
    this.renderUpdates();
    this.updateRunControls();
  }

  private setupProgressListener() {
    listen<{ progress: number; speed: string; message: string; mod_id?: string }>("steamcmd-progress", (event) => {
      this.renderProgress(event.payload);
    }).catch(() => {});
  }

  private renderProgress(payload: { progress: number; speed: string; message: string; mod_id?: string }) {
    // Olay hangi satıra aitse yalnız o satırın ilerlemesi güncellenir.
    const modId = String(payload.mod_id ?? "");
    const item = modId ? this.queue.get(modId) : undefined;
    if (item && !item.cancelRequested && item.status !== "cancelled") {
      item.status = "downloading";
      item.progress = payload.progress;
      this.renderQueue();
    }

    const bar = document.getElementById("steamcmd-progress");
    if (!bar) return;
    const fill = bar.querySelector("#steamcmd-progress-bar") as HTMLElement | null;
    const info = bar.querySelector("#steamcmd-progress-info");
    // Global bar: çalışan satırların ortalama ilerlemesi.
    const active = [...this.queue.values()].filter(
      (i) => i.status === "connecting" || i.status === "downloading"
    );
    if (active.length > 0) {
      const avg = active.reduce((sum, i) => sum + (i.progress || 0), 0) / active.length;
      if (fill) fill.style.width = `${Math.min(100, avg)}%`;
      if (info) info.textContent = `${active.length} eşzamanlı · %${Math.round(avg)}`;
    } else {
      if (fill) fill.style.width = `${Math.min(100, payload.progress)}%`;
      if (info) {
        // Aktif satır yoksa son payload (kurulum/bağlantı fazı) gösterilir.
        info.textContent = payload.message
          ? `${payload.message}${payload.speed ? ` · ${payload.speed}` : ""} · %${Math.round(payload.progress)}`
          : `%${Math.round(payload.progress)} (${payload.speed})`;
      }
    }
  }

  private showProgressBar(show: boolean, label: string, state: "connecting" | "downloading" | "done" | "error" = "downloading") {
    const bar = document.getElementById("steamcmd-progress");
    if (!bar) return;
    bar.classList.toggle("hidden", !show);
    if (show) {
      bar.dataset.state = state;
      bar.innerHTML = `
        <div class="flex justify-between text-[10px] font-mono mb-1">
          <span class="text-slate-400">${this.escapeHtml(label)}</span>
          <span class="text-slate-500" id="steamcmd-progress-info">%0</span>
        </div>
        <div class="h-2 bg-slate-800 rounded-full overflow-hidden">
          <div id="steamcmd-progress-bar" class="h-full transition-all duration-200" style="width: 0%"></div>
        </div>`;
    }
  }

  /** Sıra bittiğinde kalıcı özet: x başarılı · y hata · z iptal (IS-50). */
  private renderSummary(summary: DownloadRunSummary) {
    const el = document.getElementById("queue-summary");
    if (!el) return;
    const failedNames = summary.failed.map(
      (f) => `${f.status === "cancelled" ? "İptal: " : ""}${this.escapeHtml(f.title || f.id)}`
    );
    el.classList.remove("hidden");
    el.innerHTML = `
      <div class="ws-queue-row flex-col items-stretch gap-1">
        <div class="flex items-center justify-between gap-2">
          <span class="text-[10px] font-mono font-bold ${
            summary.error > 0 ? "text-red-400" : "text-emerald-400"
          }">${summary.success} başarılı · ${summary.error} hata · ${summary.cancelled} iptal</span>
          <button id="queue-summary-close" class="ws-btn">KAPAT</button>
        </div>
        ${
          failedNames.length
            ? `<div class="text-[10px] font-mono text-red-400 break-words">Başarısız: ${failedNames.join(", ")}</div>`
            : ""
        }
      </div>`;
    el.querySelector("#queue-summary-close")?.addEventListener("click", () => this.dismissSummary(true));

    const label = `${summary.success} başarılı · ${summary.error} hata · ${summary.cancelled} iptal`;
    this.showProgressBar(true, label, summary.error > 0 ? "error" : "done");
    // Biten işin çubuğu dolu görünür (otomatik gizlenmez).
    const fill = document.querySelector<HTMLElement>("#steamcmd-progress-bar");
    if (fill) fill.style.width = "100%";
    if (summary.error > 0) {
      this.toast(`Kuyruk bitti: ${summary.error} hata. Ayrıntı için satırlara bakın.`, "error");
    } else if (summary.cancelled > 0) {
      this.toast(`Kuyruk bitti: ${summary.success} başarılı, ${summary.cancelled} iptal.`, "warning");
    } else {
      this.toast(`Kuyruk bitti: ${summary.success} başarılı.`, "success");
    }
  }

  /** Özeti kapatır; çubuğu da gizler (otomatik gizleme yok, kullanıcı kapatır). */
  private dismissSummary(hideBar: boolean) {
    document.getElementById("queue-summary")?.classList.add("hidden");
    if (hideBar) this.showProgressBar(false, "");
  }

  private toast(msg: string, type: "success" | "error" | "info" | "warning" = "info") {
    // IS-48: ortak Toast bileşeni — hata kalıcı, diğerleri kısa süreli.
    Toast.show(msg, type);
    // Teknik ayrıntı konsolda kalır; tek görünür yüzey Toast'tır.
    console.info("[SteamCMD]", msg);
  }

  private fmt(n: number): string {
    if (n >= 1_000_000) return (n / 1_000_000).toFixed(1) + "M";
    if (n >= 1_000) return (n / 1_000).toFixed(1) + "K";
    return String(n);
  }

  private fmtSize(bytes: number): string {
    if (!bytes) return "-";
    const mb = bytes / 1024 / 1024;
    if (mb >= 1024) return (mb / 1024).toFixed(2) + " GB";
    return mb.toFixed(1) + " MB";
  }

  private fmtDate(ts: number): string {
    if (!ts) return "-";
    const d = new Date(ts * 1000);
    const dd = String(d.getDate()).padStart(2, "0");
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    return `${dd}.${mm}.${d.getFullYear()}`;
  }

  private escapeHtml(s: string): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }

  private escapeAttr(s: string): string {
    return this.escapeHtml(s).replace(/"/g, "&quot;");
  }
}

document.addEventListener("DOMContentLoaded", () => {
  enhanceSelects();
  // CSP satır içi onerror'u engeller; yüklenemeyen görseller buradan kaldırılır.
  document.addEventListener("error", (e) => {
    if (!(e.target instanceof HTMLImageElement)) return;
    e.target.closest(".ws-card")?.querySelector("img")?.parentElement?.classList.add("no-img");
    e.target.remove();
  }, true);
  new SteamCmdApp();
});
