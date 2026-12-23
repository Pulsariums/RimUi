import { i18n } from "../../services/i18nService";
import { LibraryService } from "../../services/libraryService";
import { ScenarioService } from "../../services/scenarioService";
import { modStore } from "../../store";
import { Toast } from "../shared/Toast";

/** Modların klasörlerini ve senaryo dosyalarını çöp kutusuna taşır; yalnız gerçekten silinenler listeden çıkar. */
export async function deleteMods(ids: string[]): Promise<number> {
  const mods = ids.map(id => modStore.findMod(id)).filter(m => m !== undefined);
  const onDisk = mods.filter(m => !m.isDead && m.dir_path);
  const paths = (scenario: boolean) => onDisk.filter(m => !!m.scenario === scenario).map(m => m.dir_path);
  let failed = new Map<string, string>();
  try {
    if (paths(false).length > 0) failed = new Map(await LibraryService.remove(paths(false)));
    if (paths(true).length > 0) (await ScenarioService.remove(paths(true))).forEach(([path, reason]) => failed.set(path, reason));
  } catch (err) {
    Toast.show(`${i18n.t("error_mod_delete_failed")} ${err}`, "error");
    return 0;
  }
  failed.forEach(reason => Toast.show(reason, "error"));
  const removed = mods.filter(m => !failed.has(m.dir_path));
  removed.forEach(m => modStore.removeMod(m.package_id));
  if (removed.length > 0) Toast.show(i18n.t("lib_deleted").replace("{n}", String(removed.length)), "success");
  return removed.length;
}
