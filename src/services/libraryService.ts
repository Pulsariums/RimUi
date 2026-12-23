import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { settingsStore } from "../store/settingsStore";
import { i18n } from "./i18nService";
import { workshopUrl } from "./workshopRecords";
import type { ModListGroup } from "./modListIO";

export interface LibraryItem {
  folder: string;
  path: string;
  /** Boşsa oyun bu klasörü mod olarak tanıyamaz. */
  package_id: string;
  name: string;
  author: string;
  version: string;
  supported_versions: string[];
  modified_ms: number;
  /** Klasör adından veya PublishedFileId.txt dosyasından; Atölye modu değilse boş. */
  workshop_id: string;
  problem: string;
}

export interface PackPreset {
  name: string;
  mods: string[];
  groups: ModListGroup[];
  /** Senaryo kimlikleri; ayrı durur ki eski RimUI onları oyunun mod listesine yazmasın. */
  scenarios?: string[];
  description?: string;
  game_version?: string;
  /** Paket kimliği → ad ve Atölye kimliği. */
  info?: Record<string, { name: string; workshop_id: string }>;
}

export interface ImportResult {
  source: string;
  name: string;
  status: "added" | "exists" | "list" | "scenario" | "same" | "not_a_mod" | "unsupported" | "failed";
  message: string;
}

export interface ImportReport {
  results: ImportResult[];
  preset: PackPreset | null;
}

function modsDir(): string {
  const dir = settingsStore.getSettings().rimworld_mods_path;
  if (!dir) throw new Error(i18n.t("error_mods_path_missing"));
  return dir;
}

const configPath = (): string => settingsStore.getSettings().rimworld_config_path || "";

/** Mods klasöründeki gerçek klasörlerle çalışır; kopyalar ve bozuk modlar da görünür. */
export const LibraryService = {
  list: async () => invoke<LibraryItem[]>("library_list", { modsDir: modsDir() }),
  sizes: async (paths: string[]) => invoke<Record<string, number>>("library_sizes", { modsDir: modsDir(), paths }),
  import: async (sources: string[], replace: boolean) =>
    invoke<ImportReport>("library_import", { modsDir: modsDir(), sources, replace, configPath: configPath() }),
  export: async (paths: string[], target: string, preset: PackPreset | null = null, scenarios: string[] = []) =>
    invoke<void>("library_export", { modsDir: modsDir(), paths, preset, target, scenarios, configPath: configPath() }),
  /** Çöp kutusuna taşır; taşınamayanları (yol, neden) olarak döndürür. */
  remove: async (paths: string[]) => invoke<[string, string][]>("library_delete", { modsDir: modsDir(), paths })
};

/** Modun Atölye sayfasını tarayıcıda açar; kimlik bilinmiyorsa adıyla arar. */
export function openModPage(name: string, workshopId?: string): Promise<void> {
  return openUrl(
    workshopId
      ? workshopUrl(workshopId)
      : `https://steamcommunity.com/workshop/browse/?appid=294100&searchtext=${encodeURIComponent(name)}`
  );
}

export function formatSize(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}
