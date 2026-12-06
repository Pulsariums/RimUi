import { AppSettings, ExtraModSource } from "../types";
import { Toast } from "../components/shared/Toast";

type Listener<T> = (data: T) => void;

/** Ayar şeması sürümü — bu değer yükselirse MIGRATIONS'a yeni adım eklenir */
const CURRENT_SCHEMA_VERSION = 4;

/**
 * Kullanıcı adı gömülü eski DB yolu (IS-58 göçü).
 * Herhangi bir hesabın `...\Users\<ad>\AppData\Local\RimWorldModHelper\...`
 * kalıbını yakalar; yeni göreli yol hesaplar arasında taşınabilir.
 */
const LEGACY_DB_PATH_RE = /Users[\\/]+[^\\/]+[\\/]+AppData[\\/]+Local[\\/]+RimWorldModHelper/i;

/**
 * Sürüm → migration fonksiyonları (sırayla uygulanır)
 */
const MIGRATIONS: Record<number, (s: AppSettings) => void> = {
  // v0 → v1: İlk şema. Eski kayıtlarda bulunmayan alanları tamamla.
  0: (s) => {
    if (!s.extraModSources) s.extraModSources = [];
    if (!s.historyLimit) s.historyLimit = 30;
  },
  // v1 → v2: SteamCMD yolu alanı eklendi.
  1: (s) => {
    if (!s.steamcmd_path) s.steamcmd_path = "";
  },
  // v2 → v3: Sabit kullanıcı adlı DB yolu kaldırıldı.
  // Rust, göreli "mods_cache.db" yolunu %LOCALAPPDATA%\RimWorldModHelper
  // altına kendisi çözer (data_store/cache.rs).
  2: (s) => {
    if (!s.db_path || LEGACY_DB_PATH_RE.test(s.db_path)) {
      s.db_path = "mods_cache.db";
    }
  },
  // v3 → v4: Arayüz yazı tipi tercihi eklendi.
  3: (s) => {
    if (!s.font) s.font = "inter";
  }
};

export function applyFontPreference(font?: string): void {
  const value = font === "system" || font === "mono" ? font : "inter";
  document.documentElement.dataset.font = value;
}

class SettingsStore {
  private settings: AppSettings = {
    schemaVersion: CURRENT_SCHEMA_VERSION,
    rimworld_mods_path: "",
    rimworld_config_path: "",
    // Kullanıcı hesabından bağımsız: Rust tarafı göreli yolu
    // %LOCALAPPDATA%\RimWorldModHelper\mods_cache.db olarak çözer.
    db_path: "mods_cache.db",
    rimworld_exe_path: "",
    steamcmd_path: "",
    extraModSources: [],
    historyLimit: 30,
    font: "inter"
  };

  /** Storage'a yazılamamış (kirli) alanlar — reload sırasında korunur. */
  private dirtyFields: Set<keyof AppSettings> = new Set();
  private lastErrorAt = 0;
  private lastErrorMessage = "";

  private listeners: Listener<AppSettings>[] = [];

  constructor() {
    this.loadFromLocalStorage();
    applyFontPreference(this.settings.font);
  }

  public subscribe(listener: Listener<AppSettings>) {
    this.listeners.push(listener);
    return () => { this.listeners = this.listeners.filter(l => l !== listener); };
  }

  // ============================================================
  // OKUMA / YAZMA — yazma önce, bellek sonra
  // ============================================================

  /** Donmuş kopya döndürür: çağıran store belleğini değiştiremez. */
  public getSettings(): AppSettings {
    return this.freezeSettings(this.settings);
  }

  /**
   * Ayarları yazar. Storage yazımı başarılıysa bellek güncellenir;
   * hata durumunda bellek korunur ve hata fırlatılır.
   *
   * İki pencerenin farklı alanları değiştirmesi durumunda storage'daki
   * diğer alanlar korunur: yalnız bu çağrıda değişen alanlar uygulanır.
   */
  public setSettings(newSettings: AppSettings): void {
    const changed: (keyof AppSettings)[] = [];
    const next: AppSettings = { ...this.settings };

    for (const key of Object.keys(newSettings) as (keyof AppSettings)[]) {
      const value = newSettings[key];
      if (value === undefined) continue;
      if (!this.settingsFieldEqual(this.settings[key], value)) {
        (next as Record<keyof AppSettings, unknown>)[key] = value;
        changed.push(key);
      }
    }
    next.schemaVersion = CURRENT_SCHEMA_VERSION;

    const merged = this.mergeWithStored(next, changed);

    try {
      this.writeToLocalStorage(merged);
    } catch (err) {
      changed.forEach(key => this.dirtyFields.add(key));
      const message = `Ayarlar kaydedilemedi: ${this.errorMessage(err)}`;
      this.reportError(message);
      throw err instanceof Error ? err : new Error(message);
    }

    this.settings = merged;
    applyFontPreference(this.settings.font);
    changed.forEach(key => this.dirtyFields.delete(key));
    this.notify();
  }

  /** Aynı değeri üreten alanlar "değişti" sayılmaz. */
  private settingsFieldEqual(a: unknown, b: unknown): boolean {
    if (a === b) return true;
    try {
      return JSON.stringify(a) === JSON.stringify(b);
    } catch {
      return false;
    }
  }

  /**
   * Storage'daki güncel nesneyi temel alır, yalnız değişen alanları
   * üzerine yazar. Böylece başka pencerenin yazdığı alanlar ezilmez.
   */
  private mergeWithStored(next: AppSettings, changed: (keyof AppSettings)[]): AppSettings {
    const stored = this.readStoredSettings();
    if (!stored) return { ...next, schemaVersion: CURRENT_SCHEMA_VERSION };

    const merged: AppSettings = { ...stored, schemaVersion: CURRENT_SCHEMA_VERSION };
    for (const key of changed) {
      (merged as Record<keyof AppSettings, unknown>)[key] = next[key];
    }
    return merged;
  }

  // ============================================================
  // Extra Mod Source (Harici Kaynak) Yönetimi
  // ============================================================

  public getExtraModSources(): ExtraModSource[] {
    // Donmuş kopya: çağıran iç diziyi değiştiremez.
    return Object.freeze(
      (this.settings.extraModSources || []).map(source => Object.freeze({ ...source }))
    ) as unknown as ExtraModSource[];
  }

  public addExtraModSource(path: string, name?: string): void {
    const sources = this.getExtraModSources();
    const source: ExtraModSource = {
      id: Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
      path,
      enabled: true,
      name: name || path.split('\\').pop() || path.split('/').pop() || 'Harici Kaynak'
    };
    this.setSettings({ ...this.getSettings(), extraModSources: [...sources, source] });
    // Modları yeniden tara
    void this.scanExtraSources();
  }

  public removeExtraModSource(id: string): void {
    const next = this.getExtraModSources().filter(s => s.id !== id);
    this.setSettings({ ...this.getSettings(), extraModSources: next });
    void this.scanExtraSources();
  }

  public toggleExtraModSource(id: string): void {
    const next = this.getExtraModSources().map(source =>
      source.id === id ? { ...source, enabled: !source.enabled } : source
    );
    this.setSettings({ ...this.getSettings(), extraModSources: next });
    void this.scanExtraSources();
  }

  public async scanExtraSources(): Promise<void> {
    const { modStore } = await import("../store/modStore");
    const { ModService } = await import("../services/modService");
    const enabledSources = (this.settings.extraModSources || []).filter(s => s.enabled);

    let externalMods: import("../types/mod").ModMetadata[] = [];

    for (const source of enabledSources) {
      try {
        const mods = await ModService.scanModsFromPath(source.path);
        externalMods.push(...mods.map(m => ({ ...m, isExternal: true })));
      } catch (err) {
        console.error(`[SettingsStore] Kaynak taranamadı: ${source.path}`, err);
      }
    }

    // Mevcut mod listesine harici modları ekle (kütüphaneye)
    if (externalMods.length > 0) {
      modStore.addExternalMods(externalMods);
    }
  }

  // ============================================================
  // STORAGE
  // ============================================================

  /**
   * localStorage'daki ayarları yeniden yükler ve aboneleri bilgilendirir.
   * Yerel kirli alan varsa korunur ve çakışma bildirilir; tüm nesne körlemesine
   * ezilmez.
   */
  public reloadFromStorage(): void {
    const stored = this.readStoredSettings();
    if (!stored) return;

    const merged: AppSettings = { ...this.settings };
    let conflict = false;

    for (const key of Object.keys(stored) as (keyof AppSettings)[]) {
      if (this.dirtyFields.has(key) && !this.settingsFieldEqual(stored[key], this.settings[key])) {
        conflict = true;
        continue;
      }
      (merged as Record<keyof AppSettings, unknown>)[key] = stored[key];
    }

    this.settings = merged;
    applyFontPreference(this.settings.font);

    if (conflict) {
      console.warn("[settingsStore] Ayar çakışması: yerel kirli alanlar korundu.");
      if (typeof document !== "undefined" && document.body) {
        Toast.show("Ayar çakışması: yerel değişiklikler korundu.", "warning");
      }
    }
    this.notify();
  }

  private writeToLocalStorage(settings: AppSettings): void {
    localStorage.setItem("app_settings", JSON.stringify(settings));
  }

  /** Storage'daki ayarları parse eder ve migration uygular; yoksa null. */
  private readStoredSettings(): AppSettings | null {
    const saved = localStorage.getItem("app_settings");
    if (!saved) return null;
    try {
      return this.parseAndMigrate(JSON.parse(saved) as AppSettings);
    } catch (err) {
      this.reportError(`Ayarlar okunamadı: ${this.errorMessage(err)}`);
      return null;
    }
  }

  private parseAndMigrate(parsed: AppSettings): AppSettings {
    const oldVersion = typeof parsed.schemaVersion === "number" ? parsed.schemaVersion : 0;
    let version = oldVersion;
    while (version < CURRENT_SCHEMA_VERSION) {
      const migrate = MIGRATIONS[version];
      if (migrate) migrate(parsed);
      version++;
    }
    parsed.schemaVersion = CURRENT_SCHEMA_VERSION;
    return parsed;
  }

  private loadFromLocalStorage() {
    const stored = this.readStoredSettings();
    if (stored) {
      this.settings = stored;
      return;
    }

    // Storage boş: varsayılanları yaz (ilk kurulum).
    try {
      this.writeToLocalStorage(this.settings);
    } catch (err) {
      this.reportError(`Varsayılan ayarlar kaydedilemedi: ${this.errorMessage(err)}`);
    }
  }

  private freezeSettings(settings: AppSettings): AppSettings {
    const sources = (settings.extraModSources || []).map(source =>
      Object.freeze({ ...source })
    );
    return Object.freeze({
      ...settings,
      extraModSources: Object.freeze(sources) as unknown as ExtraModSource[]
    });
  }

  private errorMessage(error: unknown): string {
    if (error instanceof Error) return error.message;
    if (typeof error === "string") return error;
    return String(error);
  }

  private reportError(message: string): void {
    console.error(`[settingsStore] ${message}`);
    const now = Date.now();
    if (message === this.lastErrorMessage && now - this.lastErrorAt < 5000) return;
    this.lastErrorMessage = message;
    this.lastErrorAt = now;
    if (typeof document !== "undefined" && document.body) {
      Toast.show(message, "error", 0);
    }
  }

  private notify() {
    this.listeners.forEach(l => l(this.getSettings()));
  }
}

export const settingsStore = new SettingsStore();
