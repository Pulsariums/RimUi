import { getCurrentWebview } from "@tauri-apps/api/webview";
import { confirmAction } from "../components/shared/ConfirmModal";
import { Toast } from "../components/shared/Toast";
import { i18n } from "../services/i18nService";
import { LibraryService, type ImportResult, type PackPreset } from "../services/libraryService";

export interface ImportHandlers {
  /** Mods klasörü değişti. */
  onAdded: () => Promise<void> | void;
  /** Bırakılan dosya mod değil mod listesiydi. */
  onList: (path: string) => void;
  /** Paketin içinde mod listesi vardı. */
  onPreset: (preset: PackPreset) => void;
}

let importing = false;

/** Klasör ve arşivleri Mods klasörüne kopyalar; kurulu olanı sormadan değiştirmez. */
export async function importMods(sources: string[], handlers: ImportHandlers): Promise<void> {
  if (sources.length === 0) return;
  if (importing) {
    Toast.show(i18n.t("import_busy"), "warning");
    return;
  }
  importing = true;
  try {
    if (sources.some(s => !/\.(rml|xml|rws|rmod|json|txt|rsc)$/i.test(s))) Toast.show(i18n.t("import_working"), "info");
    const first = await LibraryService.import(sources, false);
    let results = first.results;
    const existing = results.filter(r => r.status === "exists");
    if (existing.length > 0) {
      const names = existing.slice(0, 8).map(r => r.name);
      if (existing.length > names.length) names.push(`+${existing.length - names.length}`);
      const replace = await confirmAction(
        i18n.t("import_replace_title").replace("{n}", String(existing.length)),
        i18n.t("import_replace"),
        [...names, i18n.t("import_replace_hint")]
      );
      if (replace) {
        const second = await LibraryService.import([...new Set(existing.map(r => r.source))], true);
        results = [...results.filter(r => r.status !== "exists"), ...second.results.filter(r => existing.some(e => e.name === r.name))];
      }
    }
    await report(results, handlers);
    if (first.preset) handlers.onPreset(first.preset);
  } catch (err) {
    Toast.show(`${i18n.t("import_failed")}: ${err instanceof Error ? err.message : err}`, "error");
  } finally {
    importing = false;
  }
}

async function report(results: ImportResult[], handlers: ImportHandlers): Promise<void> {
  const of = (status: ImportResult["status"]) => results.filter(r => r.status === status);
  const added = of("added");
  if (added.length > 0) {
    await handlers.onAdded();
    Toast.show(i18n.t("import_added").replace("{n}", String(added.length)), "success");
  }
  const scenarios = of("scenario");
  if (scenarios.length > 0) {
    await handlers.onAdded();
    Toast.show(i18n.t("scenario_added").replace("{name}", scenarios.map(r => r.name).join(", ")), "success");
  }
  // Paketle gelen aynı senaryo sessiz geçer; tek başına bırakılan dosya yanıtsız kalmasın.
  const same = of("same");
  if (same.length === results.length && same.length > 0) {
    Toast.show(i18n.t("scenario_same").replace("{name}", same.map(r => r.name).join(", ")), "info");
  }
  for (const r of of("failed")) Toast.show(`${r.name}: ${r.message}`, "error");
  for (const r of of("not_a_mod")) Toast.show(i18n.t("import_not_a_mod").replace("{name}", r.name), "warning");
  for (const r of of("unsupported")) Toast.show(i18n.t("import_unsupported").replace("{name}", r.name), "warning");
  of("list").forEach(r => handlers.onList(r.source));
}

/** Pencerenin her yerine dosya ve klasör bırakılabilir. */
export function setupModDrop(handlers: ImportHandlers): void {
  const zone = document.createElement("div");
  zone.className = "drop-zone";
  zone.hidden = true;
  const box = document.createElement("div");
  box.className = "drop-zone-box";
  const title = document.createElement("strong");
  const hint = document.createElement("span");
  box.append(title, hint);
  zone.append(box);
  document.body.append(zone);

  void getCurrentWebview().onDragDropEvent(({ payload }) => {
    if (payload.type === "enter") {
      title.textContent = i18n.t("drop_title");
      hint.textContent = i18n.t("drop_hint");
      zone.hidden = false;
    } else if (payload.type === "leave") {
      zone.hidden = true;
    } else if (payload.type === "drop") {
      zone.hidden = true;
      void importMods(payload.paths, handlers);
    }
  }).catch(err => console.warn("Surukle-birak baglanamadi:", err));
}
