import { ModProfile, ModGroup, HistoryEntry, HistoryType, ProfileLibraryFile } from "../types";
import { settingsStore } from "./settingsStore";
import { Toast } from "../components/shared/Toast";
import { ProfileService } from "../services";
import { localDataDir, join } from "@tauri-apps/api/path";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { isCoreModId, normalizeModId, normalizeModIdList, toModList } from "../utils/modId";
import { applyDelta, diffLists, invertDelta, isEmptyDelta, sameList } from "../utils/listDelta";

type Listener<T> = (data: T) => void;

const STORAGE_KEY = "rimwordl_profiles";
/** Kanonik profil kütüphanesi dosyası (uygulama veri dizininde). */
const PROFILE_LIBRARY_FILE = "profiles.json";
/** 2: tarihçe tam liste yerine fark saklar. */
const PROFILE_LIBRARY_VERSION = 2;

interface WorkspaceCommit {
  activeMods: string[];
  deadMods?: string[];
  health?: "normal" | "has_kayip" | "bozuk";
  libraryOrder?: string[];
  /** Verilirse listedeki fark tarihçeye eklenir ve redo yığını temizlenir. */
  historyType?: HistoryType;
}

/** Default'un oyuna yazılmış hâli; taslak bundan ayrıdır. */
type SavedDefault = Pick<ModProfile, "active_mods" | "dead_mods" | "health" | "history" | "redo_history">;

/** Sürüm 1 tarihçesi: her adımda iki tam liste. */
interface LegacyHistoryEntry {
  type: string;
  old_active_mods: string[];
  new_active_mods: string[];
  timestamp: number;
}

/**
 * Preset ve Default farklı yaşar:
 *  - Preset'te her değişiklik anında kaydedilir.
 *  - Default oyundaki gerçek listedir. Değişiklikler yalnız bellekte taslaktır;
 *    `saveDefault` çağrılınca (oyuna yazılınca) kalıcı olur.
 */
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
  private savedDefault: SavedDefault | null = null;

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

  /** Profil dosyası okunup bellek hazır olunca çözülür. */
  public ready(): Promise<void> {
    return this.initDone;
  }

  /** Dosyayı yalnız ana pencere yazar; diğer pencerelerin kopyası eski kalabilir. */
  private static isWriter(): boolean {
    return ProfileStore.isTauriRuntime() && getCurrentWindow().label === "main";
  }

  /** Bellekteki profiller yüklendikten sonra: eski tarihçeyi çevir, Default'un kayıtlı hâlini ayır. */
  private adoptLoaded(): void {
    for (const p of this.profiles) this.migrateHistory(p);
    this.captureSavedDefault();
  }

  /** Eski kayıtları bugünkü biçime çevirir: tarihçe fark tutar, listede oyunun kendisi yer almaz. */
  private migrateHistory(profile: ModProfile): void {
    const entries = (profile.history || []) as unknown as (HistoryEntry | LegacyHistoryEntry)[];
    const active = normalizeModIdList(profile.active_mods || []);
    const mentionsCore = (e: HistoryEntry | LegacyHistoryEntry) =>
      !("old_active_mods" in e) && [...e.removed, ...e.added].some(([, id]) => isCoreModId(id));
    if (!active.some(isCoreModId) && !entries.some(e => "old_active_mods" in e || mentionsCore(e))) return;

    // Zincir sondan başa kurulur; mevcut listeye bağlanmayan eski adımlar geri alınamaz, atılır.
    const migrated: HistoryEntry[] = [];
    let cursor = active;
    for (const entry of [...entries].reverse()) {
      let before: string[] | null;
      if ("old_active_mods" in entry) {
        if (!sameList(normalizeModIdList(entry.new_active_mods), cursor)) break;
        before = normalizeModIdList(entry.old_active_mods);
      } else {
        before = applyDelta(cursor, invertDelta(entry));
      }
      if (!before) break;
      const delta = diffLists(toModList(before), toModList(cursor));
      if (!isEmptyDelta(delta)) {
        const type = entry.type === "apply" || entry.type === "preset_save" ? "game" : (entry.type as HistoryType);
        migrated.unshift({ type, timestamp: entry.timestamp, ...delta });
      }
      cursor = before;
    }
    profile.active_mods = toModList(active);
    profile.dead_mods = (profile.dead_mods || []).filter(id => !isCoreModId(id));
    profile.history = migrated;
    profile.redo_history = [];
  }

  private captureSavedDefault(): void {
    const d = this.getDefaultProfile();
    this.savedDefault = d
      ? {
          active_mods: [...(d.active_mods || [])],
          dead_mods: [...(d.dead_mods || [])],
          health: d.health,
          history: [...(d.history || [])],
          redo_history: [...(d.redo_history || [])]
        }
      : null;
  }

  /** Diske giden görünüm: Default'un taslağı değil, kayıtlı hâli yazılır. */
  private persistedProfiles(): ModProfile[] {
    return this.profiles.map(p => (p.isDefault && this.savedDefault ? { ...p, ...this.savedDefault } : p));
  }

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
    this.adoptLoaded();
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
        this.adoptLoaded();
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
        this.adoptLoaded();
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
    if (ProfileStore.isTauriRuntime() && !ProfileStore.isWriter()) return;
    try {
      // Tarihçe yalnız dosyada durur; önbellek açılışta listeyi göstermek içindir.
      localStorage.setItem(STORAGE_KEY, JSON.stringify({
        profiles: this.persistedProfiles().map(p => ({ ...p, history: [], redo_history: [] })),
        lastSelected: this.lastSelectedName
      }));
    } catch (err) {
      this.reportPersistenceError("Profil önbelleği yazılamadı (depolama kotası).", err);
    }
  }

  /** Dosya yazmasını debounce eder; yazım hatası kullanıcıya bildirilir. */
  private persist(): void {
    this.saveToCache();
    if (!this.libraryFilePath || !ProfileStore.isWriter()) return;
    if (this.writeTimer !== null) return;
    this.writeTimer = window.setTimeout(() => {
      this.writeTimer = null;
      void this.enqueueFileWrite();
    }, 250);
  }

  /** Dosyaya hemen yazar (ilk yükleme sırasında da güvenle çağrılır). */
  private async writeLibraryNow(): Promise<void> {
    if (!this.libraryFilePath || !ProfileStore.isWriter()) return;
    const library: ProfileLibraryFile = {
      schemaVersion: PROFILE_LIBRARY_VERSION,
      profiles: this.persistedProfiles(),
      lastSelected: this.lastSelectedName
    };
    await ProfileService.saveProfileLibrary(this.libraryFilePath, library);
  }

  /** Bekleyen yazımı hemen bitirir (pencere kapanmadan önce). */
  public async flush(): Promise<void> {
    if (this.writeTimer !== null) {
      window.clearTimeout(this.writeTimer);
      this.writeTimer = null;
      void this.enqueueFileWrite();
    }
    await this.writeChain;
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
      active_mods: activeMods ? toModList(activeMods) : [],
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
   * Listenin tek yazma yolu. Preset'te kalıcıdır; Default'ta taslağı değiştirir.
   * `historyType` verilirse yalnız fark tarihçeye eklenir; fark yoksa adım oluşmaz.
   */
  public commitWorkspace(key: string, data: WorkspaceCommit): boolean {
    const profile = this.findProfile(key);
    if (!profile) return false;

    const next = toModList(data.activeMods);
    const delta = diffLists(profile.active_mods || [], next);
    if (!isEmptyDelta(delta)) {
      if (data.historyType) {
        this.pushStep(profile, { type: data.historyType, timestamp: Date.now(), ...delta });
      } else {
        // Tarihçesiz değişiklik eski adımların dayandığı listeyi bozar.
        profile.history = [];
      }
      profile.redo_history = [];
    }
    profile.active_mods = next;
    if (data.deadMods !== undefined) profile.dead_mods = data.deadMods.map(normalizeModId);
    if (data.health !== undefined) profile.health = data.health;
    if (data.libraryOrder !== undefined) profile.library_order = normalizeModIdList(data.libraryOrder);
    this.touch(profile);
    return true;
  }

  private pushStep(target: Pick<ModProfile, "history">, entry: HistoryEntry): void {
    target.history = [...(target.history || []), entry].slice(-Math.max(1, this.getHistoryLimit()));
  }

  private touch(profile: ModProfile): void {
    profile.updated_at = Date.now();
    this.persist();
    this.notify();
  }

  /** Bir adım geri alır; yapılamıyorsa `false`. */
  public undo(key: string): boolean {
    return this.step(key, "history", "redo_history", true);
  }

  /** Geri alınan adımı yineler; yapılamıyorsa `false`. */
  public redo(key: string): boolean {
    return this.step(key, "redo_history", "history", false);
  }

  private step(key: string, from: "history" | "redo_history", to: "history" | "redo_history", invert: boolean): boolean {
    const profile = this.findProfile(key);
    const entry = profile?.[from]?.slice(-1)[0];
    if (!profile || !entry) return false;
    const next = applyDelta(profile.active_mods || [], invert ? invertDelta(entry) : entry);
    if (!next) {
      // Adım mevcut listeye uymuyor: yanlış liste üretmek yerine bu yığını bırak.
      profile[from] = [];
      this.touch(profile);
      return false;
    }
    profile[from] = profile[from]!.slice(0, -1);
    profile[to] = [...(profile[to] || []), entry].slice(-Math.max(1, this.getHistoryLimit()));
    profile.active_mods = next;
    this.touch(profile);
    return true;
  }

  // ============================================================
  // DEFAULT: TASLAK VE OYUNDAKİ LİSTE
  // ============================================================

  /** Default'un oyunda kayıtlı listesi. */
  public getSavedDefaultMods(): string[] {
    return this.savedDefault?.active_mods ?? [];
  }

  /** Default'ta oyuna yazılmamış taslak var mı? */
  public isDefaultDirty(): boolean {
    const d = this.getDefaultProfile();
    return !!d && !!this.savedDefault && !sameList(d.active_mods || [], this.savedDefault.active_mods);
  }

  /** Taslak oyuna yazıldı: artık Default'un kayıtlı hâli budur. */
  public saveDefault(): void {
    const d = this.getDefaultProfile();
    if (!d) return;
    this.captureSavedDefault();
    this.touch(d);
  }

  /** Taslağı atar, oyundaki listeye döner. */
  public discardDefaultDraft(): void {
    const d = this.getDefaultProfile();
    if (!d || !this.savedDefault) return;
    Object.assign(d, this.savedDefault);
    this.captureSavedDefault();
    this.touch(d);
  }

  /**
   * Oyundaki liste değişti (oyun içinden veya bir preset yazılarak). Taslak varsa
   * (veya `keepDraft`) ekrandaki listeye dokunulmaz, yalnız kayıtlı hâl güncellenir. Taslağın değişip değişmediğini döndürür.
   */
  public adoptGameList(mods: string[], keepDraft = false): boolean {
    const d = this.getDefaultProfile();
    if (!d || !this.savedDefault) return false;
    const next = toModList(mods);
    if (keepDraft || this.isDefaultDirty()) {
      const delta = diffLists(this.savedDefault.active_mods, next);
      if (!isEmptyDelta(delta)) {
        this.pushStep(this.savedDefault, { type: "game", timestamp: Date.now(), ...delta });
        this.savedDefault.redo_history = [];
        this.savedDefault.active_mods = next;
        this.touch(d);
      }
      return false;
    }
    const changed = !sameList(d.active_mods || [], next);
    // İlk okumada geri dönülecek bir liste yoktur.
    if (changed) this.commitWorkspace(d.id || d.name, { activeMods: next, historyType: d.active_mods?.length ? "game" : undefined });
    this.saveDefault();
    return changed;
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

  /** Profilin geçmiş kaydını temizle. */
  public clearHistory(key: string): boolean {
    const profile = this.findProfile(key);
    if (!profile) return false;
    profile.history = [];
    profile.redo_history = [];
    if (profile.isDefault && this.savedDefault) {
      this.savedDefault.history = [];
      this.savedDefault.redo_history = [];
    }
    this.touch(profile);
    return true;
  }

  /** Kayıp (dead) modları profilden temizle — health'i normal'e çevirir. */
  public cleanMissing(key: string): boolean {
    const profile = this.findProfile(key);
    if (!profile) return false;
    const deadSet = new Set((profile.dead_mods || []).map(normalizeModId));
    return this.commitWorkspace(key, {
      activeMods: (profile.active_mods || []).filter(id => !deadSet.has(normalizeModId(id))),
      deadMods: [],
      health: "normal",
      historyType: "clean"
    });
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
