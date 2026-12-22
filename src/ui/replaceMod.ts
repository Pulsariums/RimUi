import { invoke } from "@tauri-apps/api/core";
import { emit } from "@tauri-apps/api/event";
import { confirmAction } from "../components/shared/ConfirmModal";
import { Toast } from "../components/shared/Toast";
import { gameVersion } from "../services/gameVersion";
import { i18n } from "../services/i18nService";
import { LibraryService } from "../services/libraryService";
import { normalizeModId } from "../utils/modId";
import { downloadMod } from "./downloadMod";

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

/** Yenisini indirir ve listede eskisinin yerine koydurur. Kimlikleri aynıysa eski klasör çöpe gider, yoksa kalır. */
export async function replaceMod(old: { name: string; package_id: string; path: string }, next: Replacement): Promise<boolean> {
  const same = normalizeModId(old.package_id) === normalizeModId(next.package_id);
  const ok = await confirmAction(i18n.t("replace_title").replace("{name}", old.name), i18n.t("replace_action"), [
    i18n.t("replace_by").replace("{name}", next.name).replace("{author}", next.author),
    i18n.t(same ? "replace_same_id" : "replace_keeps_old")
  ]);
  if (!ok || !(await downloadMod(next.id, next.name))) return false;
  try {
    const fresh = (await LibraryService.list()).find(i => i.workshop_id === next.id && i.path !== old.path);
    if (!fresh?.package_id) return false;
    if (normalizeModId(fresh.package_id) === normalizeModId(old.package_id)) {
      const [failed] = await LibraryService.remove([old.path]);
      if (failed) throw new Error(failed[1]);
    }
    await emit("library-swap", { from: old.package_id, to: fresh.package_id });
    return true;
  } catch (err) {
    Toast.show(err instanceof Error ? err.message : String(err), "error");
    return false;
  }
}
