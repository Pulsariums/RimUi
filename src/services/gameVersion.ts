import { invoke } from "@tauri-apps/api/core";
import { settingsStore } from "../store/settingsStore";

let cached: { dir: string; version: Promise<string> } | null = null;

/** Kurulu oyunun sürümü ("1.6"); bilinmiyorsa boş. */
export function gameVersion(): Promise<string> {
  const dir = settingsStore.getSettings().rimworld_mods_path || "";
  if (!dir) return Promise.resolve("");
  if (cached?.dir !== dir) {
    cached = { dir, version: invoke<string | null>("game_version", { modsDir: dir }).then(v => v ?? "", () => "") };
  }
  return cached.version;
}

const compare = (a: string, b: string): number => {
  const [x, y] = [a, b].map(v => v.split(".").map(Number));
  return x[0] - y[0] || (x[1] || 0) - (y[1] || 0);
};

/**
 * Mod oyunun daha yeni bir sürümü için mi? Eski sürüm için yazılan modlar çoğu zaman çalışır,
 * yenisi için yazılanlar açılmaz; bu yüzden yalnız ikincisi uyarılır.
 */
export const needsNewerGame = (supported: string[], game: string): boolean =>
  !!game && supported.length > 0 && !supported.includes(game) && supported.some(v => compare(v, game) > 0);

export const newestVersion = (supported: string[]): string => [...supported].sort(compare).pop() ?? "";
