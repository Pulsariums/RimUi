import { invoke } from "@tauri-apps/api/core";
import { settingsStore } from "../store/settingsStore";
import type { ModMetadata } from "../types";

interface Scenario {
  id: string;
  path: string;
  name: string;
  summary: string;
  description: string;
  game_version: string;
  workshop_id: string;
  modified_ms: number;
  /** Oyunun Scenarios klasöründe mi? */
  active: boolean;
}

/** Senaryonun kullandığı içerikler: sahibi bilinenler `needs`, hiçbir kurulu modda olmayanlar `missing`. */
export interface ScenarioContent {
  missing: string[];
  /** Her içerik için onu tanımlayan modlar; biri yeter. */
  needs: string[][];
}

const paths = () => {
  const s = settingsStore.getSettings();
  return { configPath: s.rimworld_config_path || "", modsDir: s.rimworld_mods_path || "" };
};

const toMod = (s: Scenario): ModMetadata => ({
  package_id: s.id,
  name: s.name,
  author: "",
  version: "",
  description: [s.summary, s.description].filter(Boolean).join("\n\n"),
  url: "",
  preview_path: "",
  supported_versions: [],
  dependencies: [],
  load_before: [],
  load_after: [],
  dir_path: s.path,
  workshop_id: s.workshop_id || undefined,
  mtime: s.modified_ms,
  scenario: { gameVersion: s.game_version, missing: [] }
});

/** Oyunun kayıtlarının yanındaki `Scenarios` klasörü ve pasif senaryoların deposu. */
export const ScenarioService = {
  /** Listelerde mod gibi duran senaryolar ve oyunda görünenlerin kimlikleri. */
  async list(): Promise<{ mods: ModMetadata[]; active: string[] }> {
    if (!paths().configPath) return { mods: [], active: [] };
    const all = (await invoke<Scenario[]>("scenario_list", paths())) ?? [];
    return { mods: all.map(toMod), active: all.filter(s => s.active).map(s => s.id) };
  },
  /** Oyunda yalnız bu senaryolar kalır; diğerleri depoya döner. */
  apply: (ids: string[]) => invoke<void>("scenario_apply", { configPath: paths().configPath, ids }),
  /** Bütün modlar okunduğu için ilk seferde sürer; sonuç saklanır. */
  content: () => invoke<Record<string, ScenarioContent>>("scenario_content", paths()),
  /** Çöp kutusuna taşır; taşınamayanları (yol, neden) olarak döndürür. */
  remove: (files: string[]) => invoke<[string, string][]>("scenario_delete", { configPath: paths().configPath, paths: files }),
  /** Dosyaları dışa aktarılan listenin yanına koyar. */
  copyBeside: (files: string[], beside: string) => invoke<void>("scenario_copy", { configPath: paths().configPath, paths: files, beside })
};

