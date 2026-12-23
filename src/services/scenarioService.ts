import { invoke } from "@tauri-apps/api/core";
import { settingsStore } from "../store/settingsStore";
import { i18n } from "./i18nService";

export interface ScenarioMod {
  /** 1.0 ve öncesinin senaryolarında boştur; o modlar yalnız Atölye kimliğiyle bilinir. */
  package_id: string;
  workshop_id: string;
  name: string;
}

export interface Scenario {
  path: string;
  name: string;
  summary: string;
  game_version: string;
  workshop_id: string;
  modified_ms: number;
  mods: ScenarioMod[];
  /** `false`: Mods klasöründe duruyor, oyun göremez. */
  placed: boolean;
}

function paths(): { configPath: string; modsDir: string } {
  const s = settingsStore.getSettings();
  if (!s.rimworld_config_path) throw new Error(i18n.t("toast_config_path_missing"));
  if (!s.rimworld_mods_path) throw new Error(i18n.t("error_mods_path_missing"));
  return { configPath: s.rimworld_config_path, modsDir: s.rimworld_mods_path };
}

/** Oyun senaryoları Mods'tan değil, kayıtların yanındaki Scenarios klasöründen okur. */
export const ScenarioService = {
  list: async () => invoke<Scenario[]>("scenario_list", paths()),
  /** Mods klasöründeki senaryoyu yerine taşır; `source` klasör yolu ya da yeni inen modun kimliğidir. Senaryo değilse `null`. */
  place: async (source: string) => invoke<string | null>("scenario_place", { ...paths(), source }),
  remove: async (path: string) => invoke<void>("scenario_delete", { configPath: paths().configPath, path })
};

/** İnen öğe senaryoysa oyunun okuduğu klasöre taşır. */
export async function placeIfScenario(modId: string): Promise<string | null> {
  try {
    return await ScenarioService.place(modId);
  } catch (err) {
    console.warn("Senaryo taşınamadı:", modId, err);
    return null;
  }
}
