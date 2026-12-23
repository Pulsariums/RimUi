import { confirmAction } from "../components/shared/ConfirmModal";
import { gameVersion, needsNewerGame, newestVersion } from "../services/gameVersion";
import { i18n } from "../services/i18nService";
import { fetchWorkshopRecords, isScenario, recordVersions } from "../services/workshopRecords";

/** Çalışmayacak indirmeleri baştan sorar; onaylanan kimlikleri döndürür. */
export async function approveDownloads(ids: string[]): Promise<string[]> {
  let records;
  try {
    records = await fetchWorkshopRecords(ids);
  } catch {
    return ids; // Bilgi alınamıyorsa indirme engellenmez.
  }
  const game = await gameVersion();
  const reasons = new Map<string, string>();
  for (const id of ids) {
    const record = records[id];
    if (!record?.available) continue;
    const versions = recordVersions(record);
    // Senaryolar oyun sürümüne bağlı değildir; inince kendi klasörlerine taşınırlar.
    if (!isScenario(record) && needsNewerGame(versions, game)) {
      reasons.set(id, `${record.title}: ${i18n.t("guard_newer_game").replace("{v}", newestVersion(versions)).replace("{game}", game)}`);
    }
  }
  if (reasons.size === 0) return ids;
  const lines = [...reasons.values()];
  const shown = lines.slice(0, 8);
  if (lines.length > shown.length) shown.push(`+${lines.length - shown.length}`);
  const anyway = await confirmAction(i18n.t("guard_title").replace("{n}", String(reasons.size)), i18n.t("guard_anyway"), shown, i18n.t("guard_skip"));
  return anyway ? ids : ids.filter(id => !reasons.has(id));
}
