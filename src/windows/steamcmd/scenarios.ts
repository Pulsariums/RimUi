import { emit } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { confirmDelete } from "../../components/shared/ConfirmModal";
import { Toast } from "../../components/shared/Toast";
import { i18n } from "../../services/i18nService";
import { LibraryService, openModPage, type LibraryItem, type PackPreset } from "../../services/libraryService";
import { ScenarioService, type Scenario, type ScenarioMod } from "../../services/scenarioService";
import { fetchWorkshopRecords, isOutdated, type WorkshopRecord } from "../../services/workshopRecords";
import { downloadMod } from "../../ui/downloadMod";
import { importMods, type ImportHandlers } from "../../ui/importMods";
import { isDlcModId, normalizeModId } from "../../utils/modId";

const byId = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

/** Senaryolar: yerine taşıma, silme ve senaryonun yapıldığı mod listesini preset'e çevirme. */
export class ScenarioView {
  private scenarios: Scenario[] = [];
  private items: LibraryItem[] = [];
  private records: Record<string, WorkshopRecord> = {};
  private error = "";

  constructor(private readonly handlers: ImportHandlers) {
    byId("scenario-search").addEventListener("input", () => this.render());
    byId("scenario-add").addEventListener("click", () => void this.pick());
    byId("scenario-place-all").addEventListener("click", () => void this.placeAll());
    document.addEventListener("lang-changed", () => this.render());
  }

  public async load(): Promise<void> {
    try {
      [this.scenarios, this.items] = await Promise.all([ScenarioService.list(), LibraryService.list()]);
      this.error = "";
    } catch (err) {
      this.error = err instanceof Error ? err.message : String(err);
    }
    this.render();
    try {
      this.records = await fetchWorkshopRecords(this.scenarios.map(s => s.workshop_id));
      this.render();
    } catch {
      // Steam'e ulaşılamıyorsa yalnız güncelleme bilgisi eksik kalır.
    }
  }

  /** Senaryonun modundan kurulu olan. Eski senaryolar modları Atölye kimliğiyle yazar. */
  private installed(mod: ScenarioMod): LibraryItem | undefined {
    return this.items.find(i => (mod.package_id && normalizeModId(i.package_id) === normalizeModId(mod.package_id)) || (!!mod.workshop_id && i.workshop_id === mod.workshop_id));
  }

  /** DLC'ler çoğu kurulumda Mods klasöründe değildir; eksik sayılmazlar. */
  private missing(scenario: Scenario): ScenarioMod[] {
    return scenario.mods.filter(m => !isDlcModId(m.package_id) && m.package_id !== "ludeon.rimworld" && !this.installed(m));
  }

  private render(): void {
    const list = byId("scenario-list");
    const query = byId<HTMLInputElement>("scenario-search").value.trim().toLowerCase();
    const rows = this.scenarios.filter(s => !query || `${s.name} ${s.summary}`.toLowerCase().includes(query));
    byId("scenario-count").textContent = `${rows.length} / ${this.scenarios.length}`;
    byId("scenario-place-all").hidden = this.scenarios.filter(s => !s.placed).length < 2;
    if (rows.length === 0) {
      const empty = document.createElement("p");
      empty.className = "scmd-empty";
      empty.textContent = this.error || i18n.t(this.scenarios.length === 0 ? "scenario_empty" : "scmd_no_match");
      list.replaceChildren(empty);
      return;
    }
    list.replaceChildren(...rows.map(s => this.row(s)));
  }

  private row(scenario: Scenario): HTMLElement {
    const row = document.createElement("div");
    row.className = "report-copy";
    const info = document.createElement("div");
    info.className = "report-copy-info";
    const name = document.createElement("div");
    name.className = "lib-name";
    const title = document.createElement("strong");
    title.textContent = scenario.name;
    name.append(title);
    const badge = (key: string, info = false) => {
      const b = document.createElement("span");
      b.className = info ? "lib-badge is-info" : "lib-badge";
      b.textContent = i18n.t(key);
      name.append(b);
    };
    const outdated = isOutdated(this.records[scenario.workshop_id], scenario.modified_ms);
    if (!scenario.placed) badge("scenario_misplaced");
    if (outdated) badge("lib_badge_outdated", true);
    const missing = this.missing(scenario);
    const meta = document.createElement("div");
    meta.className = "lib-meta";
    meta.textContent = [
      `RimWorld ${scenario.game_version.split(".").slice(0, 2).join(".")}`,
      scenario.mods.length > 1 ? i18n.t("scenario_mods").replace("{n}", String(scenario.mods.length)) : "",
      missing.length > 0 ? i18n.t("scenario_missing").replace("{n}", String(missing.length)) : ""
    ].filter(Boolean).join(" · ");
    meta.title = missing.map(m => m.name).join("\n");
    const summary = document.createElement("p");
    summary.className = "scenario-summary";
    summary.textContent = scenario.summary;
    info.append(name, meta, summary);

    const actions = document.createElement("div");
    actions.className = "report-copy-actions";
    const act = (label: string, className: string, run: () => Promise<unknown>) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = `lib-act ${className}`;
      b.textContent = i18n.t(label);
      b.addEventListener("click", async () => {
        b.disabled = true;
        try {
          await run();
        } catch (err) {
          Toast.show(err instanceof Error ? err.message : String(err), "error");
        } finally {
          b.disabled = false;
        }
      });
      actions.append(b);
    };
    if (!scenario.placed) act("scenario_place", "is-primary", async () => {
      await this.place(scenario);
      await this.changed();
    });
    if (outdated) act("menu_update_mod", scenario.placed ? "is-primary" : "", async () => {
      if (await downloadMod(scenario.workshop_id, scenario.name)) await this.changed();
    });
    if (scenario.mods.length > 1) act("scenario_preset", "", () => this.offerPreset(scenario));
    if (scenario.workshop_id) act("detail_workshop_open", "", () => openModPage("", scenario.workshop_id));
    act("reports_open_folder", "", () => revealItemInDir(scenario.path));
    act("lib_delete", "is-danger", async () => {
      if (!(await confirmDelete(i18n.t("scenario_delete_confirm").replace("{name}", scenario.name)))) return;
      if (scenario.placed) await ScenarioService.remove(scenario.path);
      else {
        const [failed] = await LibraryService.remove([folderOf(scenario)]);
        if (failed) throw new Error(failed[1]);
      }
      await this.changed();
    });
    row.append(info, actions);
    return row;
  }

  private async place(scenario: Scenario): Promise<void> {
    const name = await ScenarioService.place(folderOf(scenario));
    if (name) Toast.show(i18n.t("scenario_placed").replace("{name}", name), "success");
  }

  private async placeAll(): Promise<void> {
    for (const scenario of this.scenarios.filter(s => !s.placed)) {
      await this.place(scenario).catch(err => Toast.show(`${scenario.name}: ${err}`, "error"));
    }
    await this.changed();
  }

  /** Listeyi ana pencere kurar; eksik modlar orada adları ve Atölye bağlantılarıyla görünür. */
  private async offerPreset(scenario: Scenario): Promise<void> {
    const known = scenario.mods
      .map(m => ({ mod: m, id: m.package_id || this.installed(m)?.package_id || "" }))
      .filter(m => m.id);
    if (known.length < 2) throw new Error(i18n.t("scenario_too_old"));
    const preset: PackPreset = {
      name: scenario.name,
      description: scenario.summary,
      mods: known.map(m => m.id),
      groups: [],
      info: Object.fromEntries(known.map(({ mod, id }) => [id, { name: mod.name, workshop_id: mod.workshop_id }]))
    };
    await emit("library-import-preset", preset);
  }

  private async pick(): Promise<void> {
    const picked = await open({ multiple: true, filters: [{ name: "RimWorld", extensions: ["rsc", "zip", "rimui"] }] });
    if (!picked) return;
    await importMods([picked].flat(), this.handlers);
    await this.load();
  }

  private async changed(): Promise<void> {
    await emit("mods-library-changed", {});
    await this.load();
  }
}

/** Yanlış yerdeki senaryonun Mods içindeki klasörü. */
const folderOf = (scenario: Scenario): string => scenario.path.replace(/[\\/][^\\/]+$/, "");
