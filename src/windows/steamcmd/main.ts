import { invoke } from "@tauri-apps/api/core";
import { openModPage, type LibraryItem } from "../../services/libraryService";
import { formatDate, installedTime } from "../../services/workshopRecords";
import { LINK_ICON } from "../../ui/sourceIcons";
import { approveDownloads } from "../../ui/downloadGuard";
import { LibraryView } from "./library";
import { ScenarioView } from "./scenarios";
import { placeIfScenario } from "../../services/scenarioService";
import "../../styles.css";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { listen, emit } from "@tauri-apps/api/event";
import { openUrl } from "@tauri-apps/plugin-opener";
import { enhanceSelects } from "../../ui/select";
import { settingsStore } from "../../store/settingsStore";
import { ModService, WorkshopItem, WorkshopDetails } from "../../services/modService";
import { i18n } from "../../services/i18nService";
import { renderModDescription, modDescriptionToPlainText } from "../../utils/modDescription";
import { Toast } from "../../components/shared/Toast";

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
  /** Çalışmayacak indirmeleri sorar; kalan kimlikleri döndürür. */
  approve: (ids: string[]) => Promise<string[]>;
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
 * - İptal: satır `cancelled` olur ve SteamCMD durdurulur. Steam istemcisinin
 *   indirmesi durdurulamaz; onun sonucu yok sayılır.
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

    const requested = (ids ?? [...this.queue.values()].filter((i) => i.status !== "done").map((i) => i.id)).filter((id) => {
      const item = this.queue.get(id);
      return !!item && item.status !== "done";
    });
    if (requested.length === 0) return;

    this.running = true;
    this.hooks.onChange();
    const summary: DownloadRunSummary = { success: 0, error: 0, cancelled: 0, failed: [] };
    const targets = await this.hooks.approve(requested);
    for (const id of requested.filter(id => !targets.includes(id))) {
      const item = this.queue.get(id);
      if (!item) continue;
      Object.assign(item, { status: "cancelled", error: i18n.t("guard_skipped") });
      summary.cancelled++;
      summary.failed.push(item);
    }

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
          if (!item.error) item.error = i18n.t("scmd_cancelled");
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
            item.error = i18n.t("scmd_cancelled_ignored");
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
            item.error = i18n.t("scmd_cancelled");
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

  /** Tek satırı iptal eder. */
  public cancel(id: string): boolean {
    const item = this.queue.get(id);
    if (!item) return false;
    if (item.status === "done") return false;
    item.cancelRequested = true;
    item.status = "cancelled";
    item.error = i18n.t("scmd_cancelled");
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
      item.error = i18n.t("scmd_cancelled");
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
  private readonly library = new LibraryView(() => this.renderUpdates(), (items) => void this.update(items));
  private readonly scenarios = new ScenarioView(this.library.handlers);
  private results: WorkshopItem[] = [];
  private downloads: DownloadManager;
  private searching = false;
  private updatesQuery = "";
  private page = 1;
  private lastQuery = "";
  /** Keşfet sekmesi ilk kez açıldığında boş aramayla varsayılan liste bir kez yüklensin. */
  private browseInitialized = false;
  private methodModalResolve: ((m: DownloadMethod | null) => void) | null = null;
  private methodModalReturnFocus: HTMLElement | null = null;
  private methodModalKeyHandler: ((e: KeyboardEvent) => void) | null = null;
  private repairPath: string | null = null;
  private detailId: string | null = null;
  /** Açılan mod detayları; kapatınca silinmez, 10 dk taze sayılır. */
  private detailCache = new Map<string, { detail: WorkshopDetails; at: number }>();
  /** Aynı mod için uçuştaki istek; eşzamanlı açılışlar tek ağ çağrısını bekler. */
  private detailPending = new Map<string, Promise<WorkshopDetails>>();
  private static readonly DETAIL_TTL_MS = 10 * 60 * 1000;
  private lightboxEl: HTMLElement | null = null;
  private lightboxImages: string[] = [];
  private lightboxIndex = 0;

  constructor() {
    this.downloads = new DownloadManager({
      approve: approveDownloads,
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
    this.setupProgressListener();
    i18n.applyI18n();
    this.updateSearchState();
    this.switchTab(location.hash.slice(1) || "installed");
    void listen<{ label: string; tab: string }>("open-tab", (e) => {
      if (e.payload.label === "steamcmd") this.switchTab(e.payload.tab);
    });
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
    return this.downloads.isRunning;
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
    if (tab === "installed") void this.library.load();
    if (tab === "updates") void this.library.load();
    if (tab === "scenarios") void this.scenarios.load();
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
        this.toast(i18n.t("scmd_busy"), "warning");
        return;
      }
      this.downloads.clear();
      this.dismissSummary(true);
      this.renderQueue();
      this.updateBadge();
    });
    document.getElementById("btn-stop-queue")?.addEventListener("click", () => {
      this.downloads.stopAll();
      this.toast(i18n.t("scmd_stopped"), "info");
    });
    document.getElementById("btn-update-all")?.addEventListener("click", () => void this.update(this.library.updates().filter(u => !u.newerGame).map(u => u.item)));
    document.getElementById("btn-check-updates")?.addEventListener("click", (e) => void this.checkUpdates(e.currentTarget as HTMLButtonElement));
    const updatesSearch = document.getElementById("updates-search") as HTMLInputElement | null;
    updatesSearch?.addEventListener("input", () => {
      this.updatesQuery = updatesSearch.value;
      this.renderUpdates();
    });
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
      this.toast(i18n.t("scmd_steam_check_failed"), "error");
      return;
    }
    if (!status.running) {
      this.toast(i18n.t("scmd_steam_closed"), "error");
      return;
    }
    if (!status.rimworld) {
      this.toast(i18n.t("scmd_steam_no_license"), "error");
      return;
    }
    this.chooseMethod("steam");
  }

  /** Seçili yönteme göre indirir; yöntem iptal edilirse MethodCancelledError. */
  private async downloadWithMethod(modId: string, signal: AbortSignal): Promise<void> {
    const method = await this.ensureMethod(signal);
    if (signal.aborted) throw new Error(i18n.t("scmd_cancelled"));
    if (!method) throw new MethodCancelledError(i18n.t("scmd_no_method"));
    if (method === "steam") {
      await ModService.steamDownloadMod(modId);
    } else {
      // İndirme öncesi: bozuk/eksik yolu çöz ve ayarlara işle (backend ensure akışını besler)
      await this.syncSteamcmdPath();
      if (signal.aborted) throw new Error(i18n.t("scmd_cancelled"));
      // İptal, SteamCMD henüz başlamadıysa (sırada bekliyorsa) başlayana kadar yinelenir.
      let running = true;
      const stop = async () => {
        while (running && !(await invoke<boolean>("cancel_download", { modId }))) await new Promise(r => setTimeout(r, 500));
      };
      signal.addEventListener("abort", () => void stop(), { once: true });
      try {
        await ModService.downloadMod(modId);
      } finally {
        running = false;
      }
      // Otomatik kurulduysa yeni yolu kalıcı yap
      void this.syncSteamcmdPath();
    }
    const scenario = await placeIfScenario(modId);
    if (scenario) Toast.show(i18n.t("scenario_placed").replace("{name}", scenario), "success");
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
    this.toast(i18n.t("scmd_path_repaired"), "success");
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
      resultsEl?.replaceChildren(this.fetchError(err, () => void this.search(q, this.page)));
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

  /** Steam'e ulaşılamadığında yerinde gösterilir: ne olduğu, asıl neden ve yeniden deneme. */
  private fetchError(err: unknown, retry: () => void): HTMLElement {
    const box = document.createElement("div");
    box.className = "scmd-empty fetch-error";
    const text = document.createElement("p");
    text.textContent = i18n.t("scmd_error_scrape");
    const reason = document.createElement("p");
    reason.className = "fetch-error-reason";
    reason.textContent = err instanceof Error ? err.message : String(err);
    const button = document.createElement("button");
    button.type = "button";
    button.className = "lib-act";
    button.textContent = i18n.t("deps_retry");
    button.addEventListener("click", retry);
    box.append(text, reason, button);
    return box;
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
      detailEl.replaceChildren(this.fetchError(err, () => void this.showDetail(id)));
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
            ${/^\d*$/.test(d.author) ? "" : `${this.escapeHtml(d.author)} · `}ID: ${d.id} ${verBadge}
          </div>
          <div class="ws-stats">
            ${d.score > 0 ? `<div class="ws-stat"><b>${d.score.toFixed(1)}</b><span>${i18n.t("scmd_rating")}</span></div>` : ""}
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
        this.toast(i18n.t("scmd_busy"), "warning");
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
          ? `<button class="ws-btn ws-btn-danger" data-cancel="${item.id}">${i18n.t("scmd_cancel")}</button>`
          : canRetry
            ? `<button class="ws-btn ws-btn-primary" data-retry="${item.id}">${i18n.t("btn_retry")}</button>`
            : "";
        const rmBtn = active ? "" : `<button class="ws-btn ws-btn-danger" data-rm="${item.id}" title="${i18n.t("scmd_remove_title")}">✕</button>`;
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
      case "cancelled": return `<span class="scmd-status text-slate-300 border border-slate-700">${i18n.t("scmd_st_cancelled")}</span>`;
    }
  }

  /** Çalışma durumuna göre düğme kilitleri (IS-49). */
  private updateRunControls() {
    const running = this.busy;
    const downloadBtn = document.getElementById("btn-download-queue") as HTMLButtonElement | null;
    if (downloadBtn) downloadBtn.disabled = running;
    const updateAllBtn = document.getElementById("btn-update-all") as HTMLButtonElement | null;
    if (updateAllBtn) updateAllBtn.disabled = running || this.library.updates().every(u => u.newerGame);
    const clearBtn = document.getElementById("btn-clear-queue") as HTMLButtonElement | null;
    if (clearBtn) {
      clearBtn.disabled = running;
      const key = running ? "scmd_stop_first" : "scmd_clear_queue";
      clearBtn.setAttribute("data-i18n", key);
      clearBtn.textContent = i18n.t(key);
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
      <button type="button" class="ws-lightbox-close" aria-label="${i18n.t("btn_close")}">×</button>
      <button type="button" class="ws-lightbox-nav prev" aria-label="${i18n.t("scmd_prev")}">‹</button>
      <img class="ws-lightbox-img" alt="" />
      <button type="button" class="ws-lightbox-nav next" aria-label="${i18n.t("scmd_next")}">›</button>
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

  private async checkUpdates(button: HTMLButtonElement) {
    button.disabled = true;
    await this.library.checkWorkshop(true);
    button.disabled = false;
  }

  /** Verilen kurulu modları kuyruğa ekleyip yeniden indirir. */
  private async update(items: LibraryItem[]) {
    if (items.length === 0) return;
    if (this.busy) {
      this.toast(i18n.t("scmd_busy"), "warning");
      return;
    }
    for (const i of items) {
      this.downloads.add({ id: i.workshop_id, title: i.name, author: i.author, preview_url: "", version: i.supported_versions[i.supported_versions.length - 1] ?? "" });
    }
    this.switchTab("queue");
    try {
      await this.downloads.start([...new Set(items.map(i => i.workshop_id))]);
    } catch (err) {
      this.toast(`${i18n.t("scmd_update_start_failed")}: ${err}`, "error");
    }
  }

  private onDownloaded() {
    // Yeni indirilen modları Kurulu listesine yansıt
    void this.library.load();
    // Ana pencereye haber ver → kütüphane arka planda sessizce tazelenir
    emit("mods-library-changed", {}).catch(() => {});
  }

  private renderUpdates() {
    const el = document.getElementById("updates-list");
    if (!el) return;
    const updates = this.library.updates();
    const { tracked, checked, error } = this.library.status();
    const badge = document.getElementById("updates-badge");
    if (badge) {
      const count = updates.filter(u => !u.newerGame).length;
      badge.textContent = String(count);
      badge.hidden = count === 0;
    }
    const status = document.getElementById("updates-status");
    if (status) status.textContent = i18n.t("updates_status").replace("{n}", String(updates.filter(u => !u.newerGame).length)).replace("{all}", String(tracked));
    this.updateRunControls();

    const q = this.updatesQuery.trim().toLowerCase();
    const rows = updates.filter(({ item }) => !q || [item.name, item.package_id, item.workshop_id, item.author].some(v => v.toLowerCase().includes(q)));
    if (rows.length === 0) {
      const empty = document.createElement("p");
      empty.className = "scmd-empty";
      empty.textContent = error || i18n.t(q && updates.length > 0 ? "scmd_no_match" : checked || tracked === 0 ? "updates_none" : "updates_checking");
      el.replaceChildren(empty);
      return;
    }
    const lang = i18n.getCurrentLang();
    el.replaceChildren(...rows.map(({ item, record, newerGame }) => {
      const row = document.createElement("div");
      row.className = "lib-row is-static";
      const info = document.createElement("div");
      info.className = "lib-info";
      const name = document.createElement("div");
      name.className = "lib-name";
      const title = document.createElement("strong");
      title.textContent = item.name;
      name.append(title);
      if (newerGame) {
        const blocked = document.createElement("span");
        blocked.className = "lib-badge";
        blocked.textContent = i18n.t("badge_newer_game").replace("{v}", newerGame);
        blocked.title = i18n.t("updates_newer_hint");
        name.append(blocked);
      }
      const meta = document.createElement("div");
      meta.className = "lib-meta";
      meta.textContent = `${i18n.t("workshop_installed_at")}: ${formatDate(installedTime(record, item.modified_ms), lang)} → ${i18n.t("workshop_updated_at")}: ${formatDate(record.time_updated, lang)}`;
      info.append(name, meta);
      const page = document.createElement("button");
      page.type = "button";
      page.className = "lib-icon";
      page.innerHTML = LINK_ICON;
      page.title = i18n.t("open_mod_page");
      page.addEventListener("click", () => void openModPage(item.name, item.workshop_id));
      const update = document.createElement("button");
      update.type = "button";
      update.className = "lib-act";
      update.textContent = i18n.t("scmd_update");
      update.disabled = this.busy;
      update.addEventListener("click", () => void this.update([item]));
      row.append(info, page, update);
      return row;
    }));
  }

  private renderAll() {
    this.renderResults();
    this.renderQueue();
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
      if (info) info.textContent = `${i18n.t("scmd_concurrent").replace("{n}", String(active.length))} · %${Math.round(avg)}`;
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
      (f) => this.escapeHtml(f.title || f.id)
    );
    const label = i18n.t("scmd_summary")
      .replace("{ok}", String(summary.success))
      .replace("{err}", String(summary.error))
      .replace("{cancel}", String(summary.cancelled));
    el.classList.remove("hidden");
    el.innerHTML = `
      <div class="ws-queue-row flex-col items-stretch gap-1">
        <div class="flex items-center justify-between gap-2">
          <span class="text-[10px] font-mono font-bold ${
            summary.error > 0 ? "text-red-400" : "text-emerald-400"
          }">${label}</span>
          <button id="queue-summary-close" class="ws-btn">${i18n.t("btn_close")}</button>
        </div>
        ${
          failedNames.length
            ? `<div class="text-[10px] font-mono text-red-400 break-words">${i18n.t("scmd_failed_list")}: ${failedNames.join(", ")}</div>`
            : ""
        }
      </div>`;
    el.querySelector("#queue-summary-close")?.addEventListener("click", () => this.dismissSummary(true));

    this.showProgressBar(false, "");
    this.toast(label, summary.error > 0 ? "error" : summary.cancelled > 0 ? "warning" : "success");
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
  // CSP satır içi onerror'u engeller. Bağlantı kopması geçicidir: görsel üç kez daha denenir, sonra kaldırılır.
  document.addEventListener("error", (e) => {
    const img = e.target;
    if (!(img instanceof HTMLImageElement)) return;
    const tries = Number(img.dataset.tries ?? 0);
    if (tries < 3) {
      img.dataset.tries = String(tries + 1);
      window.setTimeout(() => {
        const { src } = img;
        img.removeAttribute("src");
        img.src = src;
      }, 1500 * (tries + 1));
      return;
    }
    img.closest(".ws-card")?.querySelector("img")?.parentElement?.classList.add("no-img");
    img.remove();
  }, true);
  new SteamCmdApp();
});
