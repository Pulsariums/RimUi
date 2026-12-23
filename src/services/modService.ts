import { invoke } from "@tauri-apps/api/core";
import { i18n } from "./i18nService";
import type { Incompatibility, ModMetadata, ModsConfig, SortResult } from "../types";
import { CORE_PACKAGE_ID, isCoreModId, isScenarioId } from "../utils/modId";
import { safeInvoke } from "./tauriBridge";
import { settingsStore } from "../store/settingsStore";
import { localDataDir, join } from "@tauri-apps/api/path";

export interface DetectedPaths {
  mods_path: string | null;
  config_path: string | null;
  executable_path: string | null;
  game_path?: string;
  exe_path?: string;
  workshop_path?: string;
  steamcmd_path?: string;
}

export interface SteamNativeStatus {
  running: boolean;
  rimworld: boolean;
  available: boolean;
}

export interface WorkshopItem {
  id: string;
  title: string;
  author: string;
  preview_url: string;
  /** Modun desteklediği en yüksek RimWorld sürümü (ör. "1.6"). Etikette yoksa boş. */
  version: string;
}

export interface WorkshopDetails {
  id: string;
  title: string;
  description: string;
  preview_url: string;
  screenshots: string[];
  author: string;
  /** Modun desteklediği en yüksek RimWorld sürümü (ör. "1.6"). Etikette yoksa boş. */
  version: string;
  file_size: number;
  time_updated: number;
  subscriptions: number;
  favorites: number;
  score: number;
  votes_up: number;
  votes_down: number;
}

export class ModService {
  /** Aynı pencere içinde eşzamanlı taramaları tek uçuşa indirir. */
  private static scanInFlight: { key: string; promise: Promise<ModMetadata[]> } | null = null;

  /**
   * Göreli `db_path` değerini Rust `cache.rs` ile AYNI konuma çözer:
   * `%LOCALAPPDATA%\RimWorldModHelper\<dosya>`. Mutlak yol olduğu gibi kalır.
   *
   * `clear_mods_cache` yalnız uygulama veri dizinindeki mutlak yolu kabul
   * ettiği için bu çözüm zorunludur.
   */
  private static async resolveDbPath(dbPath: string): Promise<string> {
    const trimmed = (dbPath || "").trim();
    if (
      trimmed &&
      (/^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith("\\\\") || trimmed.startsWith("/"))
    ) {
      return trimmed;
    }
    const base = await localDataDir();
    return join(base, "RimWorldModHelper", trimmed || "mods_cache.db");
  }

  /**
   * Detects typical RimWorld and ModsConfig.xml paths on Windows.
   */
  static async detectRimworldPaths(): Promise<DetectedPaths> {
    return safeInvoke<DetectedPaths>("detect_rimworld_paths");
  }

  /**
   * Scans a directory for RimWorld mods.
   *
   * Aynı anda gelen istekler tek `scan_mods` çağrısında birleşir; Rust tarafı
   * da (tek uçuş kilidi + 10 sn önbellek) pencereler arası tekrarları keser.
   */
  static async scanMods(modsDir: string, dbPath: string): Promise<ModMetadata[]> {
    const resolvedDb = await ModService.resolveDbPath(dbPath);
    const key = `${modsDir}\u0000${resolvedDb}`;
    if (ModService.scanInFlight?.key === key) return ModService.scanInFlight.promise;
    const promise = safeInvoke<ModMetadata[]>("scan_mods", { modsDir, dbPath: resolvedDb })
      .then((mods) => mods.filter((m) => !isCoreModId(m.package_id)));
    ModService.scanInFlight = { key, promise };
    try {
      return await promise;
    } finally {
      if (ModService.scanInFlight?.promise === promise) ModService.scanInFlight = null;
    }
  }

  /**
   * Reads the active mods configuration from ModsConfig.xml.
   */
  static async readModsConfig(path: string): Promise<ModsConfig> {
    return safeInvoke<ModsConfig>("read_mods_config", { path });
  }

  /**
   * Saves the active mods configuration to ModsConfig.xml atomically.
   */
  static async saveModsConfig(path: string, config: ModsConfig): Promise<void> {
    return safeInvoke<void>("save_mods_config", { path, config: { ...config, active_mods: config.active_mods.filter((id) => !isScenarioId(id)) } });
  }

  /** Rastgele bir metin dosyasını okur (preset içe aktarma için) */
  static async readTextFile(path: string): Promise<string> {
    return safeInvoke<string>("read_text_file", { path });
  }

  /** Rastgele bir metin dosyasını yazar (preset dışa aktarma için) */
  static async writeTextFile(path: string, content: string): Promise<void> {
    return safeInvoke<void>("write_text_file", { path, content });
  }

  /** SteamCMD durumunu çözer: ok / found_elsewhere / missing */
  static async steamcmdResolve(configuredPath: string): Promise<{ status: string; path: string | null }> {
    return safeInvoke<{ status: string; path: string | null }>("steamcmd_resolve", { configuredPath });
  }

  /** SteamCMD'yi tek tıkla indirip kurar (yönetilen klasöre), yolu döndürür. */
  static async steamcmdSetup(): Promise<string> {
    return safeInvoke<string>("steamcmd_setup");
  }

  /** Steam client'ı şu an çalışıyor mu? */
  static async steamClientAvailable(): Promise<boolean> {
    return safeInvoke<boolean>("steam_client_available");
  }

  /** Steam client durumu + hesapta RimWorld lisansı var mı? */
  static async steamNativeStatus(): Promise<SteamNativeStatus> {
    return safeInvoke<SteamNativeStatus>("steam_native_status");
  }

  /** Mod listesi dosyası; `.rimui` içinden yalnız liste, oyun kaydından yalnız başlık okunur. */
  static async readModList(path: string): Promise<string> {
    return invoke<string>("read_mod_list", { path });
  }

  static async exportTextFile(path: string, content: string): Promise<void> {
    return invoke<void>("export_text_file", { path, content });
  }

  /** Steam client üzerinden workshop indirme (kullanıcının açık oturumuyla). */
  static async steamDownloadMod(modId: string): Promise<void> {
    const { rimworld_mods_path } = settingsStore.getSettings();
    if (!rimworld_mods_path) throw new Error(i18n.t("error_mods_path_missing"));
    return safeInvoke<void>("steam_download_mod", { installDir: rimworld_mods_path, modId });
  }

  static async downloadMod(modId: string): Promise<string> {
    const { steamcmd_path, rimworld_mods_path } = settingsStore.getSettings();
    // steamcmd_path boş olabilir: backend (ensure_steamcmd) yönetilen klasörden
    // bulur, cihazda arar veya tek tıkla kurar — burada ENGELLEME.
    if (!rimworld_mods_path) throw new Error(i18n.t("error_mods_path_missing"));
    return safeInvoke<string>("download_mod", { steamcmdPath: steamcmd_path || "", installDir: rimworld_mods_path, modId });
  }

  /** SteamCMD eşzamanlı indirme sayısını backend'e bildirir (1-100). */
  static async setDownloadConcurrency(max: number): Promise<void> {
    await safeInvoke<void>("set_download_concurrency", { max });
  }

  /** Steam Workshop'ta arama (topluluk sayfası scrape, anahtar gerektirmez) */
  static async searchWorkshop(query: string, page = 1, section = "readytouseitems", sort = "textsearch"): Promise<WorkshopItem[]> {
    return invoke<WorkshopItem[]>("workshop_search", { query, page, section, sort });
  }

  /** Mod detayı + ekran görüntüleri (scrape) */
  static async getWorkshopDetails(id: string): Promise<WorkshopDetails> {
    return invoke<WorkshopDetails>("workshop_details", { id });
  }

  /** Kurulu bir modun package_id / adı → nümerik workshop ID'sini bulur (güncelleme akışı) */
  static async workshopResolve(packageId: string, name: string): Promise<string> {
    return safeInvoke<string>("workshop_resolve", { packageId, name });
  }

  /** Google Translate (dili otomatik algılar). Erişilemezse hata fırlatır. */
  static async translateText(text: string, targetLang: string): Promise<string> {
    return safeInvoke<string>("translate_text", { text, target: targetLang });
  }

  /**
   * ModsConfig.xml ve harici kaynak dışında bir klasörden mod tara
   * (harici kaynak ekleme akışı için).
   */
  static async scanModsFromPath(path: string): Promise<ModMetadata[]> {
    return safeInvoke<ModMetadata[]>("scan_mods_from_path", { path });
  }

  /**
   * Harici bir modu RimWorld/Mods klasörüne taşır.
   */
  static async moveModToRimworld(sourcePath: string, targetDir: string): Promise<string> {
    return safeInvoke<string>("move_mod_to_rimworld", { sourcePath, targetDir });
  }

  /**
   * RimSort 4-Tier + Kahn's Algorithm ile aktif modları sıralar.
   * Sıralı package_id listesi döndürür; bağımlılık döngüsünde hata fırlatır.
   */
  static async sortModsRimworld(ids: string[], find: (id: string) => ModMetadata | undefined): Promise<SortResult> {
    const scenarios = ids.filter(isScenarioId);
    const mods = [CORE_PACKAGE_ID, ...ids.filter((id) => !isScenarioId(id))].map((id) => {
      const m = find(id);
      return { id, dependencies: m?.dependencies ?? [], loadBefore: m?.load_before ?? [], loadAfter: m?.load_after ?? [] };
    });
    const { order, ignored } = await safeInvoke<Omit<SortResult, "beforeCore">>("sort_mods_rimworld", { mods });
    const core = order.indexOf(CORE_PACKAGE_ID);
    return { order: [...order.filter((_, i) => i !== core), ...scenarios], beforeCore: order.slice(0, core), ignored };
  }

  /**
   * Oyuna yazılacak listeye oyunun kendisini ekler: Harmony gibi "Core'dan önce"
   * kuralı olan modlar başta kalır, Core onların hemen ardına gelir. Senaryolar mod değildir, çıkarılır.
   */
  static async withCore(list: string[], find: (id: string) => ModMetadata | undefined): Promise<string[]> {
    const ids = list.filter((id) => !isScenarioId(id));
    const first = new Set((await ModService.sortModsRimworld(ids, find)).beforeCore);
    const at = ids.findIndex((id) => !first.has(id));
    const split = at < 0 ? ids.length : at;
    return [...ids.slice(0, split), CORE_PACKAGE_ID, ...ids.slice(split)];
  }

  /** Topluluk kurallarını hazırlar (sıralama kullanır), bildirilen uyumsuzlukları döndürür. */
  static async loadCommunityRules(): Promise<Incompatibility[]> {
    return safeInvoke<Incompatibility[]>("load_community_rules");
  }

  /**
   * SQLite mod önbelleğini siler (bir sonraki taramada yeniden oluşturulur).
   */
  static async clearModsCache(dbPath: string): Promise<void> {
    return safeInvoke<void>("clear_mods_cache", {
      dbPath: await ModService.resolveDbPath(dbPath)
    });
  }

  static async launchGame(exePath: string): Promise<void> {
    return safeInvoke<void>("launch_game", { path: exePath });
  }

  /** Oyun güncellenince açılış dosyası değiştiyse yenisini, yoksa verileni döndürür. */
  static async currentGameExe(path: string): Promise<string> {
    return invoke<string>("current_game_exe", { path });
  }

  /** Kurulu oyunun tam sürümü ("1.7.5028 rev893"); okunamazsa `null`. */
  static async installedVersion(modsDir: string): Promise<string | null> {
    return invoke<string | null>("installed_game_version", { modsDir }).catch(() => null);
  }
}
