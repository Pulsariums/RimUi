import { ModProfile, ModGroup, HistoryEntry, ProfileLibraryFile } from "../types";
import { settingsStore } from "./settingsStore";
import { Toast } from "../components/shared/Toast";
import { ProfileService } from "../services";
import { localDataDir, join } from "@tauri-apps/api/path";
import { normalizeModId, normalizeModIdList } from "../utils/modId";

type Listener<T> = (data: T) => void;

const STORAGE_KEY = "rimwordl_profiles";
/** Kanonik profil kütüphanesi dosyası (uygulama veri dizininde). */
const PROFILE_LIBRARY_FILE = "profiles.json";
const PROFILE_LIBRARY_VERSION = 1;

/** modStore'un ürettiği olaylar dışında kalan snapshot türleri. */
export type ProfileSnapshotType = "apply" | "preset_save";

interface WorkspaceCommit {
  activeMods: string[];
  deadMods?: string[];
  health?: "normal" | "has_kayip" | "bozuk";
  libraryOrder?: string[];
  /** Verilirse geçmişe eklenir ve redo (future) yığını temizlenir. */
  historyEntry?: HistoryEntry;
}

class ProfileStore {
  private profiles: ModProfile[] = [];
  /** Son seçili profil adı (kullanıcıya gösterilen ad). */
  private lastSelectedName: string | null = null;

  /** Kanonik JSON dosyasının yolu; Tauri yoksa null (yalnız önbellek). */
  private libraryFilePath: string | null = null;
  /** Dosya ilk yüklemesinin bitişi (dış yazımlar bunu bekler). */
  private initDone: Promise<void>;
  private resolveInit: () => void = () => undefined;
  private writeTimer: number | null = null;
  private writeChain: Promise<void> = Promise.resolve();
  private lastErrorAt = 0;
  private lastErrorMessage = "";
  /**
   * Bir profilin aktif listesinin son yazımdan ÖNCEKİ hâli.
   * `recordSnapshot` UYGULA/PRESETE KAYDET adımını doğru eski durumla
   * kaydedebilsin diye tutulur (yazım sırası eski hâli ezdiğinde kullanılır).
   */
  private previousActiveMods: Map<string, string[]> = new Map();

  private listeners: Listener<ModProfile[]>[] = [];

  constructor() {
    this.initDone = new Promise<void>((resolve) => { this.resolveInit = resolve; });
    this.loadFromCache();
    void this.initLibraryFile();
  }

  // ============================================================
  // ABONELİK
  // ============================================================

  public subscribe(listener: Listener<ModProfile[]>) {
    this.listeners.push(listener);
    return () => { this.listeners = this.listeners.filter(l => l !== listener); };
  }

  // ============================================================
  // KALICILIK — JSON kanonik, localStorage açılış önbelleği
  // ============================================================

  private static isTauriRuntime(): boolean {
    return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
  }

  /** Açılış önbelleğini (localStorage) senkron okur; UI hemen dolabilsin. */
  private loadFromCache(): void {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as { profiles?: ModProfile[]; lastSelected?: string | null };
        this.profiles = parsed.profiles || [];
        this.lastSelectedName = parsed.lastSelected || null;
      }
    } catch (err) {
      this.reportPersistenceError("Profil önbelleği okunamadı; varsayılan profil kullanılıyor.", err);
    }

    if (this.profiles.length === 0) {
      this.profiles = [this.createDefaultProfile()];
      this.lastSelectedName = "Default";
    }
    this.ensureProfileIds();
    if (!this.lastSelectedName || !this.findProfile(this.lastSelectedName)) {
      this.lastSelectedName = this.getDefaultProfile()?.name ?? this.profiles[0].name;
    }
  }

  /** Kanonik JSON dosyasını okur; yoksa localStorage'dan bir kez göç ettirir. */
  private async initLibraryFile(): Promise<void> {
    try {
      if (!ProfileStore.isTauriRuntime()) {
        console.info("[profileStore] Tauri ortamı yok; profiller yalnız localStorage önbelleğinde tutuluyor.");
        return;
      }

      // Rust `safe_path` yalnız %LOCALAPPDATA%\<RimWorldModHelper|RimWorldForge>
      // ve %APPDATA% altındaki aynı adlara yazmaya izin verir. Bu yüzden dosya
      // Tauri appDataDir (identifier) altına değil, cache.rs'in kullandığı
      // %LOCALAPPDATA%\RimWorldModHelper dizinine yazılır.
      const base = await localDataDir();
      this.libraryFilePath = await join(base, "RimWorldModHelper", PROFILE_LIBRARY_FILE);

      const loaded = await ProfileService.loadProfileLibrary(this.libraryFilePath);

      if (loaded && Array.isArray(loaded.profiles)) {
        // Kanonik kaynak: JSON. localStorage yalnız önbellek.
        this.profiles = loaded.profiles;
        this.lastSelectedName = loaded.lastSelected ?? null;
        this.ensureProfileIds();
        if (this.profiles.length === 0) {
          this.profiles = [this.createDefaultProfile()];
          this.lastSelectedName = "Default";
        }
        if (!this.lastSelectedName || !this.findProfile(this.lastSelectedName)) {
          this.lastSelectedName = this.getDefaultProfile()?.name ?? this.profiles[0].name;
        }
        this.saveToCache();
        this.notify();
        return;
      }

      if (loaded && typeof (loaded as unknown as ModProfile).name === "string") {
        // Eski tek-profil dosyası → kütüphaneye göç.
        const single = loaded as unknown as ModProfile;
        this.profiles = [single];
        this.lastSelectedName = single.name;
        this.ensureProfileIds();
        this.saveToCache();
        this.notify();
        await this.writeLibraryNow();
        return;
      }

      // JSON yok: localStorage önbelleğinden bir kez göç ettir, sonra JSON'a yaz.
      if (this.profiles.length === 0) {
        this.profiles = [this.createDefaultProfile()];
        this.lastSelectedName = "Default";
      }
      this.ensureProfileIds();
      this.saveToCache();
      await this.writeLibraryNow();
    } catch (err) {
      // Parse/erişim hatasında belleği sıfırlama; önbellek korunur ve hata bildirilir.
      this.reportPersistenceError(
        "Profil dosyası yüklenemedi. localStorage önbelleği kullanılıyor; değişiklikler yazılamayabilir.",
        err
      );
    } finally {
      this.resolveInit();
    }
  }

  /** localStorage önbelleğini yazar (açılışta hızlı yükleme için). */
  private saveToCache(): void {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({
        profiles: this.profiles,
        lastSelected: this.lastSelectedName
      }));
    } catch (err) {
      this.reportPersistenceError("Profil önbelleği yazılamadı (depolama kotası).", err);
    }
  }

  /** Dosya yazmasını debounce eder; yazım hatası kullanıcıya bildirilir. */
  private persist(): void {
    this.saveToCache();
    if (!this.libraryFilePath) return;
    if (this.writeTimer !== null) return;
    this.writeTimer = window.setTimeout(() => {
      this.writeTimer = null;
      void this.enqueueFileWrite();
    }, 250);
  }

  /** Dosyaya hemen yazar (ilk yükleme sırasında da güvenle çağrılır). */
  private async writeLibraryNow(): Promise<void> {
    if (!this.libraryFilePath) return;
    const library: ProfileLibraryFile = {
      schemaVersion: PROFILE_LIBRARY_VERSION,
      profiles: this.profiles,
      lastSelected: this.lastSelectedName
    };
    await ProfileService.saveProfileLibrary(this.libraryFilePath, library);
  }

  private enqueueFileWrite(): Promise<void> {
    const run = async (): Promise<void> => {
      // İlk yükleme (kanonik dosya okuması) bitmeden yazma yapma.
      await this.initDone;
      await this.writeLibraryNow();
    };

    this.writeChain = this.writeChain
      .then(run)
      .catch((err) => {
        this.reportPersistenceError("Profil dosyasına yazılamadı.", err);
      });
    return this.writeChain;
  }

  private reportPersistenceError(message: string, err: unknown): void {
    console.error(`[profileStore] ${message}`, err);
    const now = Date.now();
    // Aynı hatayı 5 saniyede bir göster (sürükleme sırasında toast yağmuru olmasın).
    if (message === this.lastErrorMessage && now - this.lastErrorAt < 5000) return;
    this.lastErrorMessage = message;
    this.lastErrorAt = now;
    if (typeof document !== "undefined" && document.body) {
      Toast.show(message, "error", 0);
    }
  }

  // ============================================================
  // PROFİL ÇÖZÜMLEME (isim veya id)
  // ============================================================

  /** Profili önce id ile, sonra isimle bulur. */
  private findProfile(key: string): ModProfile | undefined {
    return this.profiles.find(p => p.id === key) ?? this.profiles.find(p => p.name === key);
  }

  private getDefaultProfile(): ModProfile | undefined {
    return this.profiles.find(p => p.isDefault) ?? this.profiles.find(p => p.name === "Default");
  }

  /** Eski kayıtlarda id yoksa kararlı bir id üret (migration) ve tekrarları çöz. */
  private ensureProfileIds(): void {
    const used = new Set<string>();
    let changed = false;
    this.profiles.forEach(p => {
      if (!p.id || used.has(p.id)) {
        p.id = this.slugId(p.name);
        changed = true;
      }
      used.add(p.id);
    });
    if (changed) this.saveToCache();
  }

  private slugId(name: string): string {
    const base = normalizeModId(name).replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "profil";
    return `${base}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  }

  /** Geçmiş (snapshot) adım limiti — ayarlardan okunur. */
  public getHistoryLimit(): number {
    return settingsStore.getSettings().historyLimit ?? 30;
  }

  // ============================================================
  // DEFAULT PROFİL
  // ============================================================

  private createDefaultProfile(): ModProfile {
    return {
      id: "default-profile",
      name: "Default",
      active_mods: [],
      groups: [],
      dead_mods: [],
      health: "normal",
      history: [],
      redo_history: [],
      isDefault: true,
      created_at: Date.now(),
      updated_at: Date.now()
    };
  }

  public getDefaultName(): string {
    return "Default";
  }

  // ============================================================
  // GETTERS
  // ============================================================

  public getProfiles(): ModProfile[] {
    return this.profiles;
  }

  public getProfileNames(): string[] {
    return this.profiles.map(p => p.name);
  }

  public getLastSelectedName(): string | null {
    return this.lastSelectedName;
  }

  public getSelectedName(): string | null {
    return this.lastSelectedName;
  }

  /** Seçili profil nesnesini döndür (isim veya id ile çözülür). */
  public getActiveProfile(): ModProfile | undefined {
    if (!this.lastSelectedName) return undefined;
    return this.findProfile(this.lastSelectedName);
  }

  // ============================================================
  // PRESET YÖNETİMİ
  // ============================================================

  /**
   * Yeni preset oluştur — varsayılan olarak şu anki çalışma alanını kopyalar.
   * (Boş preset için activeMods/groups parametresiz çağrılır.)
   */
  public addProfile(name: string, activeMods?: string[], groups?: ModGroup[], description?: string, deadMods?: string[], health?: "normal" | "has_kayip" | "bozuk"): boolean {
    if (this.findProfile(name)) return false;
    const now = Date.now();
    this.profiles.push({
      id: this.slugId(name),
      name,
      description: description || "",
      active_mods: activeMods ? normalizeModIdList(activeMods) : [],
      groups: groups ? groups.map(g => ({ ...g, modIds: normalizeModIdList(g.modIds) })) : [],
      dead_mods: deadMods ? deadMods.map(normalizeModId) : [],
      health: health || "normal",
      history: [],
      redo_history: [],
      isDefault: false,
      created_at: now,
      updated_at: now
    });
    this.persist();
    this.notify();
    return true;
  }

  public removeProfile(key: string): boolean {
    const profile = this.findProfile(key);
    if (!profile || profile.isDefault) return false;
    this.profiles = this.profiles.filter(p => p !== profile);
    if (this.lastSelectedName === profile.name || this.lastSelectedName === profile.id) {
      this.lastSelectedName = this.getDefaultProfile()?.name ?? this.profiles[0]?.name ?? "Default";
    }
    this.persist();
    this.notify();
    return true;
  }

  public renameProfile(oldKey: string, newName: string): boolean {
    if (this.findProfile(newName)) return false;
    const profile = this.findProfile(oldKey);
    if (!profile || profile.isDefault) return false;
    const wasSelected = this.lastSelectedName === profile.name || this.lastSelectedName === profile.id;
    profile.name = newName;
    if (wasSelected) this.lastSelectedName = newName;
    profile.updated_at = Date.now();
    this.persist();
    this.notify();
    return true;
  }

  // ============================================================
  // SEÇİM / KAYDET
  // ============================================================

  /** Preset seç — yalnız seçimi takip et; mod listesi modStore'dan yönetilir. */
  public selectProfile(key: string): boolean {
    const profile = this.findProfile(key);
    if (!profile) return false;
    this.lastSelectedName = profile.name;
    this.persist();
    return true;
  }

  /**
   * Aktif listeyi ezmeden HEMEN önce önceki hâli saklar.
   * `recordSnapshot` bu değeri `old_active_mods` olarak kullanır; böylece
   * önce `saveActiveToProfile` çağrılsa bile geri alma noktası kaybolmaz.
   */
  private rememberPreviousActive(profile: ModProfile): void {
    this.previousActiveMods.set(
      profile.id || profile.name,
      normalizeModIdList(profile.active_mods || [])
    );
  }

  /**
   * Aktif çalışma alanını presete kaydeder (auto-save / undo-redo yazımı).
   *
   * `groups` parametresi bilinçli olarak YOK SAYILIR: hedef profil kendi
   * gruplarını korur, aktif çalışma alanının grupları başka profile
   * bulaştırılmaz. Grup değişiklikleri `saveGroupsToProfile` ile yazılır.
   */
  public saveActiveToProfile(
    key: string,
    activeMods: string[],
    _groups?: ModGroup[],
    deadMods?: string[],
    health?: "normal" | "has_kayip" | "bozuk",
    history?: HistoryEntry[],
    libraryOrder?: string[]
  ): boolean {
    const profile = this.findProfile(key);
    if (!profile) return false;
    this.rememberPreviousActive(profile);
    profile.active_mods = normalizeModIdList(activeMods);
    if (deadMods !== undefined) profile.dead_mods = deadMods.map(normalizeModId);
    if (health !== undefined) profile.health = health;
    if (history !== undefined) {
      const limit = Math.max(1, this.getHistoryLimit());
      profile.history = history.slice(-limit);
    }
    if (libraryOrder !== undefined) profile.library_order = normalizeModIdList(libraryOrder);
    profile.updated_at = Date.now();
    this.persist();
    this.notify();
    return true;
  }

  /**
   * Çalışma alanının tek yazma yolu: aktif modlar, ölü listesi, sağlık,
   * kütüphane sırası ve (varsa) yeni geçmiş adımı tek seferde yazılır.
   * Yeni geçmiş adımı redo (future) yığınını temizler.
   */
  public commitWorkspace(key: string, data: WorkspaceCommit): boolean {
    const profile = this.findProfile(key);
    if (!profile) return false;

    this.rememberPreviousActive(profile);
    profile.active_mods = normalizeModIdList(data.activeMods);
    if (data.deadMods !== undefined) profile.dead_mods = data.deadMods.map(normalizeModId);
    if (data.health !== undefined) profile.health = data.health;
    if (data.libraryOrder !== undefined) profile.library_order = normalizeModIdList(data.libraryOrder);

    if (data.historyEntry) {
      const limit = Math.max(1, this.getHistoryLimit());
      profile.history = [...(profile.history || []), data.historyEntry].slice(-limit);
      profile.redo_history = [];
    }

    profile.updated_at = Date.now();
    this.persist();
    this.notify();
    return true;
  }

  /** Profil gruplarını yazar (modStore grup düzenlemelerinin tek kanalı). */
  public saveGroupsToProfile(key: string, groups: ModGroup[]): boolean {
    const profile = this.findProfile(key);
    if (!profile) return false;
    profile.groups = groups.map(g => ({
      ...g,
      modIds: normalizeModIdList(g.modIds)
    }));
    profile.updated_at = Date.now();
    this.persist();
    this.notify();
    return true;
  }

  /**
   * modStore'un üretmediği olaylar (UYGULA / PRESETE KAYDET) için tek
   * snapshot adımı ekler. Çalışma alanı düzenlemeleri burayı kullanmaz;
   * onların geçmişi yalnız modStore'dan yazılır.
   */
  public recordSnapshot(
    key: string,
    type: ProfileSnapshotType,
    newActiveMods: string[],
    changedIds: string[] = []
  ): boolean {
    const profile = this.findProfile(key);
    if (!profile) return false;
    if (type !== "apply" && type !== "preset_save") return false;

    // Çağıranın hemen öncesinde yaptığı yazımın önceki hâli; yoksa mevcut hâl.
    const profileKey = profile.id || profile.name;
    const previous = this.previousActiveMods.get(profileKey) ??
      normalizeModIdList(profile.active_mods || []);
    this.previousActiveMods.delete(profileKey);

    const limit = Math.max(1, this.getHistoryLimit());
    const entry: HistoryEntry = {
      type,
      changed_ids: changedIds.map(normalizeModId),
      old_active_mods: [...previous],
      new_active_mods: normalizeModIdList(newActiveMods),
      timestamp: Date.now()
    };
    profile.history = [...(profile.history || []), entry].slice(-limit);
    // Yeni düzenleme redo (future) yığınını temizler.
    profile.redo_history = [];
    profile.active_mods = normalizeModIdList(newActiveMods);
    profile.updated_at = Date.now();
    this.persist();
    this.notify();
    return true;
  }

  /** Profilin geçmiş kaydını temizle. */
  public clearHistory(key: string): boolean {
    const profile = this.findProfile(key);
    if (!profile) return false;
    profile.history = [];
    profile.redo_history = [];
    profile.updated_at = Date.now();
    this.persist();
    this.notify();
    return true;
  }

  /** Kayıp (dead) modları profilden temizle — health'i normal'e çevirir. */
  public cleanMissing(key: string): boolean {
    const profile = this.findProfile(key);
    if (!profile) return false;
    const deadSet = new Set((profile.dead_mods || []).map(normalizeModId));
    profile.active_mods = (profile.active_mods || []).filter(id => !deadSet.has(normalizeModId(id)));
    profile.dead_mods = [];
    profile.health = "normal";
    profile.updated_at = Date.now();
    this.persist();
    this.notify();
    return true;
  }

  /** Redo yığınını kalıcı olarak yaz (uygulama kapanınca da korunur). */
  public setRedoHistory(key: string, entries: HistoryEntry[]): boolean {
    const profile = this.findProfile(key);
    if (!profile) return false;
    profile.redo_history = entries;
    profile.updated_at = Date.now();
    this.persist();
    return true;
  }

  // ============================================================
  // COMPAT: subscribeList
  // ============================================================

  private listListeners: Listener<string[]>[] = [];

  public subscribeList(listener: Listener<string[]>) {
    this.listListeners.push(listener);
    return () => { this.listListeners = this.listListeners.filter(l => l !== listener); };
  }

  // ============================================================
  // NOTIFICATIONS
  // ============================================================

  private notify(): void {
    this.listeners.forEach(l => l(this.profiles));
    this.notifyList();
  }

  private notifyList(): void {
    const names = this.profiles.map(p => p.name);
    this.listListeners.forEach(l => l(names));
  }
}

export const profileStore = new ProfileStore();
