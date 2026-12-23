import { Toast } from "../components/shared/Toast";
import { i18n } from "../services/i18nService";
import { ModService } from "../services/modService";
import { placeIfScenario } from "../services/scenarioService";
import { approveDownloads } from "./downloadGuard";

/** Tek modu seçili yöntemle indirir; vazgeçilirse veya inmezse `false`. Hatayı komutlar bildirir. */
export async function downloadMod(id: string, name: string): Promise<boolean> {
  try {
    if ((await approveDownloads([id])).length === 0) return false;
    Toast.show(i18n.t("toast_mod_downloading").replace("{name}", name), "info");
    if (localStorage.getItem("scmd_download_method") === "steam") await ModService.steamDownloadMod(id);
    else await ModService.downloadMod(id);
    const scenario = await placeIfScenario(id);
    Toast.show(scenario ? i18n.t("scenario_placed").replace("{name}", scenario) : i18n.t("toast_mod_updated").replace("{name}", name), "success");
    return true;
  } catch (err) {
    console.error("İndirme başarısız:", id, err);
    return false;
  }
}
