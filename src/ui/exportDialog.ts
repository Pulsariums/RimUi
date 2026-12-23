import { save } from "@tauri-apps/plugin-dialog";
import { listen } from "@tauri-apps/api/event";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { Toast } from "../components/shared/Toast";
import { i18n } from "../services/i18nService";
import { formatSize, LibraryService, type PackPreset } from "../services/libraryService";
import { buildExportContent, packGroups, type ExportFormat } from "../services/modListIO";
import { ScenarioService } from "../services/scenarioService";
import { ModService } from "../services/modService";
import { modStore } from "../store";
import type { ModMetadata, ModProfile, ModsConfig } from "../types";
import { isScenarioId, normalizeModId } from "../utils/modId";

const FORMATS: ExportFormat[] = ["rimui", "rml", "modsconfig", "txt"];
const EXTENSION: Record<ExportFormat, string> = { rimui: "rimui", rml: "rml", modsconfig: "xml", txt: "txt" };

/** Senaryoların kullandığı ama listede olmayan modlar ve hiçbir modda bulunmayan içerikler. */
function scenarioProblems(scenarios: ModMetadata[], ids: string[], find: (id: string) => ModMetadata | undefined): string[] {
  const listed = new Set(ids.map(normalizeModId));
  return scenarios.flatMap(s => {
    const absent = s.dependencies.filter(d => ![d, ...(s.dependency_alternatives?.[d] ?? [])].some(o => listed.has(o)));
    const unknown = s.scenario?.missing ?? [];
    return [
      ...(absent.length > 0 ? [i18n.t("export_scenario_needs").replace("{name}", s.name).replace("{mods}", absent.map(d => find(d)?.name ?? d).join(", "))] : []),
      ...(unknown.length > 0 ? [i18n.t("export_scenario_unknown").replace("{name}", s.name).replace("{names}", unknown.join(", "))] : [])
    ];
  });
}

/**
 * Preset'i dışa aktarır. Grupları, senaryoları ve mod dosyalarını yalnız RimUI biçimi taşır; diğer biçimler
 * oyunun ve diğer yöneticilerin okuduğu düz listelerdir, bu yüzden o seçenekler onlarda kapalıdır.
 * `gameOrder` oyunun kendisi dahil yazılacak sırayı verir.
 */
export async function showExportDialog(profile: ModProfile, gameOrder: () => Promise<string[]>, config?: ModsConfig): Promise<void> {
  const find = (id: string): ModMetadata | undefined => modStore.findMod(id);
  const ids = profile.active_mods;
  const mods = ids.map(find).filter((m): m is ModMetadata => !!m);
  // DLC'ler satın alınır, paketlenmez; yüklü olmayan modun da dosyası yoktur.
  const packable = mods.filter(m => !m.isDlc && !m.isDead && !m.scenario && m.dir_path);
  const unpackable = ids.filter(id => { const m = find(id); return !m || m.isDead; }).length;
  const scenarios = mods.filter(m => m.scenario && !m.isDead);
  const groups = packGroups(profile.groups);
  let order: string[] = [];
  let modBytes: number | null = null;
  let format: ExportFormat = "rimui";
  let busy = false;

  const overlay = document.createElement("div");
  overlay.className = "industrial-popup-overlay";
  overlay.innerHTML = `
    <div class="industrial-popup w-[520px] max-w-[calc(100vw-48px)]" role="dialog" aria-modal="true">
      <h3></h3>
      <div class="export-formats" role="radiogroup"></div>
      <div class="export-options">
        <label class="export-option"><input type="checkbox" id="export-groups" /><span></span></label>
        <label class="export-option"><input type="checkbox" id="export-mods" /><span></span></label>
        <label class="export-option" hidden><input type="checkbox" id="export-scenarios" checked /><span></span></label>
      </div>
      <div class="export-warnings"></div>
      <p class="export-size"></p>
      <div class="industrial-popup-actions">
        <button type="button" class="btn-cancel"></button>
        <button type="button" class="btn-confirm" disabled></button>
      </div>
    </div>`;
  const $ = <T extends HTMLElement>(s: string) => overlay.querySelector(s) as T;
  const withGroups = $<HTMLInputElement>("#export-groups");
  const withMods = $<HTMLInputElement>("#export-mods");
  const besides = $<HTMLInputElement>("#export-scenarios");
  const size = $(".export-size");
  const cancel = $<HTMLButtonElement>(".btn-cancel");
  const confirm = $<HTMLButtonElement>(".btn-confirm");
  $("h3").textContent = `${i18n.t("preset_export_title")} · ${profile.name}`;
  cancel.textContent = i18n.t("popup_cancel");
  confirm.textContent = i18n.t("preset_export");
  withGroups.checked = groups.length > 0;

  const radios = FORMATS.map(f => {
    const row = document.createElement("label");
    row.className = "export-format";
    const input = document.createElement("input");
    input.type = "radio";
    input.name = "export-format";
    input.value = f;
    input.checked = f === format;
    const text = document.createElement("span");
    const title = document.createElement("strong");
    title.textContent = `${i18n.t(`export_format_${f}`)} (.${EXTENSION[f]})`;
    const sub = document.createElement("small");
    sub.textContent = i18n.t(`export_format_${f}_sub`);
    text.append(title, sub);
    row.append(input, text);
    input.addEventListener("change", () => {
      format = f;
      render();
    });
    return row;
  });
  $(".export-formats").append(...radios);

  const pack = (): PackPreset => ({
    name: profile.name,
    description: profile.description ?? "",
    game_version: config?.version ?? "",
    mods: ids.filter(id => !isScenarioId(id)),
    scenarios: ids.filter(isScenarioId),
    groups: withGroups.checked ? groups : [],
    // Alan kişide olmayan mod, adı ve Atölye bağlantısıyla görünür; oradan indirilebilir.
    info: Object.fromEntries(mods.map(m => [m.package_id, { name: m.name, workshop_id: m.workshop_id ?? "" }]))
  });
  const text = () => buildExportContent(profile, order, format as Exclude<ExportFormat, "rimui">, find, config);
  const bytes = (value: string) => new TextEncoder().encode(value).length;

  const render = () => {
    const own = format === "rimui";
    const option = (input: HTMLInputElement, label: string, possible: boolean) => {
      const row = input.closest("label")!;
      input.disabled = busy || !own || !possible;
      row.classList.toggle("is-off", !own || !possible);
      row.querySelector("span")!.textContent = own ? label : `${label} · ${i18n.t("export_only_rimui")}`;
    };
    option(withGroups, i18n.t("export_with_groups").replace("{n}", String(groups.length)), groups.length > 0);
    option(withMods, i18n.t("export_with_mods").replace("{n}", String(packable.length)).replace("{size}", modBytes === null ? "…" : formatSize(modBytes)), packable.length > 0);
    // RimUI paketi senaryoları kendisi taşır; diğer biçimlere sığmazlar.
    besides.closest("label")!.hidden = own || scenarios.length === 0;
    besides.disabled = busy;
    radios.forEach(r => { r.querySelector("input")!.disabled = busy; });
    confirm.disabled = busy || order.length === 0;

    const packing = own && withMods.checked;
    if (order.length === 0 || (packing && modBytes === null)) size.textContent = i18n.t("export_size_working");
    else if (own) size.textContent = i18n.t("export_size_most").replace("{size}", formatSize(bytes(JSON.stringify(pack())) + (packing ? modBytes ?? 0 : 0)));
    else size.textContent = i18n.t("export_size").replace("{size}", formatSize(bytes(text())));
    if (packing && unpackable > 0) size.textContent += ` ${i18n.t("export_unpackable").replace("{n}", String(unpackable))}`;
  };

  const close = () => {
    document.removeEventListener("keydown", onKey);
    overlay.remove();
  };
  const onKey = (e: KeyboardEvent) => { if (e.key === "Escape" && !busy) close(); };
  document.addEventListener("keydown", onKey);
  cancel.addEventListener("click", () => { if (!busy) close(); });
  overlay.addEventListener("click", (e) => { if (e.target === overlay && !busy) close(); });
  withGroups.addEventListener("change", render);
  withMods.addEventListener("change", render);

  confirm.addEventListener("click", async () => {
    const name = profile.name.replace(/[\\/:*?"<>|]/g, " ").trim() || "preset";
    const target = await save({
      defaultPath: format === "modsconfig" ? "ModsConfig.xml" : `${name}.${EXTENSION[format]}`,
      filters: [{ name: i18n.t(`export_format_${format}`), extensions: [EXTENSION[format]] }]
    });
    if (!target) return;
    busy = true;
    render();
    const stop = await listen<number>("library-export-progress", (e) => { confirm.textContent = `%${e.payload}`; });
    try {
      const files = scenarios.map(m => m.dir_path);
      if (format === "rimui") await LibraryService.export(withMods.checked ? packable.map(m => m.dir_path) : [], target, pack(), files);
      else {
        await ModService.exportTextFile(target, text());
        if (besides.checked && files.length > 0) await ScenarioService.copyBeside(files, target);
      }
      close();
      Toast.show(i18n.t("toast_preset_exported").replace("{name}", profile.name), "success");
      void revealItemInDir(target).catch(() => {});
    } catch (err) {
      busy = false;
      confirm.textContent = i18n.t("btn_retry");
      render();
      Toast.show(`${i18n.t("toast_export_failed")}: ${err instanceof Error ? err.message : err}`, "error");
    } finally {
      stop();
    }
  });

  besides.closest("label")!.querySelector("span")!.textContent = i18n.t("export_scenarios_beside").replace("{n}", String(scenarios.length));
  $(".export-warnings").append(...scenarioProblems(scenarios, ids, find).map(line => {
    const p = document.createElement("p");
    p.textContent = line;
    return p;
  }));

  render();
  document.body.append(overlay);
  confirm.focus();
  void gameOrder().then(o => { order = o; render(); }, err => Toast.show(String(err), "error"));
  void LibraryService.sizes(packable.map(m => m.dir_path)).then(s => {
    modBytes = Object.values(s).reduce((a, b) => a + b, 0);
    render();
  }, err => Toast.show(String(err), "error"));
}
