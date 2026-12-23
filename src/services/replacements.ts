import { invoke } from "@tauri-apps/api/core";
import { gameVersion } from "./gameVersion";

/** Bırakılan bir modun yerini alan mod ("Use This Instead" veritabanı). */
export interface Replacement {
  id: string;
  name: string;
  author: string;
  package_id: string;
  versions: string[];
}

/** Atölye kimliği → yenisi. Kurulu oyunda çalışmayan öneriler verilmez; ağ yoksa boş döner. */
export async function findReplacements(ids: string[]): Promise<Record<string, Replacement>> {
  const wanted = [...new Set(ids.filter(Boolean))];
  if (wanted.length === 0) return {};
  try {
    const [found, game] = await Promise.all([invoke<Record<string, Replacement>>("mod_replacements", { ids: wanted }), gameVersion()]);
    return Object.fromEntries(Object.entries(found ?? {}).filter(([, r]) => !game || r.versions.includes(game)));
  } catch (err) {
    console.warn("Yeni sürüm listesi alınamadı:", err);
    return {};
  }
}
