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

const FORMATS: ExportFormat[] = ["rimui", "rml", "modsconfig", "txt"];
const EXTENSION: Record<ExportFormat, string> = { rimui: "rimui", rml: "rml", modsconfig: "xml", txt: "txt" };

/**
 * Preset'i dışa aktarır. Grupları ve mod dosyalarını yalnız RimUI biçimi taşır; diğer biçimler
 * oyunun ve diğer yöneticilerin okuduğu düz listelerdir, bu yüzden o seçenekler onlarda kapalıdır.
 * `gameOrder` oyunun kendisi dahil yazılacak sırayı verir.
 */
export async function showExportDialog(profile: ModProfile, gameOrder: () => Promise<string[]>, config?: ModsConfig): Promise<void> {
  const find = (id: string): ModMetadata | undefined => modStore.findMod(id);
  const ids = profile.active_mods;
  const mods = ids.map(find).filter((m): m is ModMetadata => !!m);
  // DLC'ler satın alınır, paketlenmez; yüklü olmayan modun da dosyası yoktur.
  const packable = mods.filter(m => !m.isDlc && !m.isDead && m.dir_path);
  const unpackable = ids.filter(id => { const m = find(id); return !m || m.isDead; }).length;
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
        <div class="export-scenarios" hidden></div>
      </div>
      <p class="export-size"></p>
      <div class="industrial-popup-actions">
        <button type="button" class="btn-cancel"></button>
        <button type="button" class="btn-confirm" disabled></button>
      </div>
    </div>`;
  const $ = <T extends HTMLElement>(s: string) => overlay.querySelector(s) as T;
  const withGroups = $<HTMLInputElement>("#export-groups");
  const withMods = $<HTMLInputElement>("#export-mods");
  const scenarioBox = $(".export-scenarios");
  const scenarios = () => [...scenarioBox.querySelectorAll<HTMLInputElement>("input:checked")].map(i => i.value);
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
    mods: ids,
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
    scenarioBox.hidden = !own || scenarioBox.childElementCount === 0;
    scenarioBox.querySelectorAll("input").forEach(i => { i.disabled = busy; });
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
      if (format === "rimui") await LibraryService.export(withMods.checked ? packable.map(m => m.dir_path) : [], target, pack(), scenarios());
      else await ModService.exportTextFile(target, text());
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

  render();
  document.body.append(overlay);
  confirm.focus();
  void gameOrder().then(o => { order = o; render(); }, err => Toast.show(String(err), "error"));
  void ScenarioService.list().then(all => {
    const placed = all.filter(s => s.placed);
    if (placed.length === 0) return;
    const head = document.createElement("strong");
    head.textContent = i18n.t("export_scenarios");
    scenarioBox.append(head, ...placed.map(s => {
      const row = document.createElement("label");
      const input = document.createElement("input");
      input.type = "checkbox";
      input.value = s.path;
      const name = document.createElement("span");
      name.textContent = s.name;
      row.append(input, name);
      return row;
    }));
    render();
  }, () => {});
  void LibraryService.sizes(packable.map(m => m.dir_path)).then(s => {
    modBytes = Object.values(s).reduce((a, b) => a + b, 0);
    render();
  }, err => Toast.show(String(err), "error"));
}
