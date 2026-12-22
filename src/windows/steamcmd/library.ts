import { emit, listen } from "@tauri-apps/api/event";
import { open, save } from "@tauri-apps/plugin-dialog";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { confirmDelete } from "../../components/shared/ConfirmModal";
import { promptGroupName } from "../../components/shared/GroupNameModal";
import { Toast } from "../../components/shared/Toast";
import { favorites } from "../../services/favoritesStore";
import { favoriteStar, LINK_ICON } from "../../ui/sourceIcons";
import { i18n } from "../../services/i18nService";
import { formatSize, LibraryService, openModPage, type LibraryItem } from "../../services/libraryService";
import { gameVersion, needsNewerGame, newestVersion } from "../../services/gameVersion";
import { isDlcModId } from "../../utils/modId";
import { fetchWorkshopRecords, isOutdated, isScenario, recordVersions, type WorkshopRecord } from "../../services/workshopRecords";
import { importMods, setupModDrop, type ImportHandlers } from "../../ui/importMods";

type Filter = "all" | "favorite" | "outdated" | "removed" | "newer" | "scenario" | "duplicate" | "broken" | "workshop" | "local";
type Sort = "name" | "favorite" | "size" | "newest" | "author";

const FOLDER = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>';

const byId = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

/** Diskteki bütün modlar: seçme, içeri alma, paketleme, gruplama, silme. */
export class LibraryView {
  private items: LibraryItem[] = [];
  private sizes: Record<string, number> = {};
  private records: Record<string, WorkshopRecord> = {};
  private checkError = "";
  private game = "";
  private selected = new Set<string>();
  private anchor: string | null = null;
  private loading = false;
  private reloadAgain = false;

  private readonly handlers: ImportHandlers = {
    onAdded: async () => {
      await this.changed();
    },
    // Presetleri ana pencere yönetir.
    onList: (path) => void emit("library-import-list", { path }),
    onPreset: (preset) => void emit("library-import-preset", preset)
  };

  /** `onData`: kurulu modlar veya Steam bilgileri değişti. `onUpdate`: seçilen modlar güncellensin. */
  constructor(private readonly onData: () => void, private readonly onUpdate: (items: LibraryItem[]) => void) {
    setupModDrop(this.handlers);
    byId("lib-search").addEventListener("input", () => this.render());
    byId("lib-filter").addEventListener("change", () => this.render());
    byId("lib-sort").addEventListener("change", () => this.render());
    byId("lib-add-files").addEventListener("click", () => void this.pick(false));
    byId("lib-add-folder").addEventListener("click", () => void this.pick(true));
    byId("lib-all").addEventListener("click", () => this.toggleAll());
    byId("lib-activate").addEventListener("click", () => this.sendIds("library-activate"));
    byId("lib-favorite").addEventListener("click", () => favorites.toggle(this.chosen().map(i => i.package_id)));
    favorites.subscribe(() => this.render());
    byId("lib-group").addEventListener("click", () => void this.group());
    byId("lib-update").addEventListener("click", () => this.onUpdate(this.chosen().filter(i => i.workshop_id)));
    byId("lib-export").addEventListener("click", () => void this.export());
    byId("lib-delete").addEventListener("click", () => void this.remove());
    byId("lib-list").addEventListener("click", (e) => this.onRowClick(e));
    void listen<number>("library-export-progress", (e) => {
      byId("lib-export").textContent = `%${e.payload}`;
    });
    document.addEventListener("lang-changed", () => this.render());
  }

  public async load(): Promise<void> {
    if (this.loading) {
      this.reloadAgain = true;
      return;
    }
    this.loading = true;
    try {
      do {
        this.reloadAgain = false;
        [this.items, this.game] = await Promise.all([LibraryService.list(), gameVersion()]);
      } while (this.reloadAgain);
      const paths = new Set(this.items.map(i => i.path));
      this.selected = new Set([...this.selected].filter(p => paths.has(p)));
      this.render();
      this.onData();
      void this.checkWorkshop();
      const unknown = this.items.map(i => i.path).filter(p => !(p in this.sizes));
      if (unknown.length > 0) {
        Object.assign(this.sizes, await LibraryService.sizes(unknown));
        this.render();
      }
    } catch (err) {
      byId("lib-list").textContent = err instanceof Error ? err.message : String(err);
    } finally {
      this.loading = false;
    }
  }

  /** Steam bilgilerini alır; `force` son denetimin yaşına bakmaz. */
  public async checkWorkshop(force = false): Promise<void> {
    const ids = this.items.map(i => i.workshop_id).filter(Boolean);
    if (ids.length === 0) return;
    try {
      this.records = await (force ? fetchWorkshopRecords(ids, 0) : fetchWorkshopRecords(ids));
      this.checkError = "";
    } catch (err) {
      this.checkError = String(err);
    }
    this.render();
    this.onData();
  }

  private isOutdated(item: LibraryItem): boolean {
    return isOutdated(this.records[item.workshop_id], item.modified_ms);
  }

  /** Atölyede daha yenisi olan modlar; aynı mod bir kez. `newerGame`: güncel hâli bu oyunda açılmaz. */
  public updates(): { item: LibraryItem; record: WorkshopRecord; newerGame: string }[] {
    const seen = new Set<string>();
    return this.items
      .filter(i => this.isOutdated(i) && !seen.has(i.workshop_id) && !!seen.add(i.workshop_id))
      .map(item => {
        const record = this.records[item.workshop_id];
        const versions = recordVersions(record);
        return { item, record, newerGame: needsNewerGame(versions, this.game) ? newestVersion(versions) : "" };
      })
      .sort((a, b) => b.record.time_updated - a.record.time_updated);
  }

  public setFilter(filter: string): void {
    const select = byId<HTMLSelectElement>("lib-filter");
    select.value = filter;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  }

  /** Güncelleme sekmesinin durum satırı için. */
  public status(): { tracked: number; checked: boolean; error: string } {
    return {
      tracked: new Set(this.items.map(i => i.workshop_id).filter(Boolean)).size,
      checked: Object.keys(this.records).length > 0,
      error: this.checkError
    };
  }

  private async changed(): Promise<void> {
    await emit("mods-library-changed", {});
    await this.load();
  }

  private copies(): Map<string, number> {
    const count = new Map<string, number>();
    for (const i of this.items) if (i.package_id) count.set(i.package_id, (count.get(i.package_id) ?? 0) + 1);
    return count;
  }

  private visible(): LibraryItem[] {
    const query = byId<HTMLInputElement>("lib-search").value.trim().toLowerCase();
    const filter = byId<HTMLSelectElement>("lib-filter").value as Filter;
    const sort = byId<HTMLSelectElement>("lib-sort").value as Sort;
    const copies = this.copies();
    const keep: Record<Filter, (i: LibraryItem) => boolean> = {
      all: () => true,
      favorite: i => favorites.has(i.package_id),
      outdated: i => this.isOutdated(i),
      removed: i => this.records[i.workshop_id]?.available === false,
      newer: i => needsNewerGame(i.supported_versions, this.game),
      scenario: i => isScenario(this.records[i.workshop_id]),
      duplicate: i => (copies.get(i.package_id) ?? 0) > 1,
      broken: i => !!i.problem && !isScenario(this.records[i.workshop_id]),
      workshop: i => !!i.workshop_id,
      local: i => !i.workshop_id
    };
    const text = new Intl.Collator(i18n.getCurrentLang(), { sensitivity: "base", numeric: true });
    const order: Record<Sort, (a: LibraryItem, b: LibraryItem) => number> = {
      name: (a, b) => text.compare(a.name, b.name),
      favorite: (a, b) => Number(favorites.has(b.package_id)) - Number(favorites.has(a.package_id)) || text.compare(a.name, b.name),
      author: (a, b) => text.compare(a.author, b.author) || text.compare(a.name, b.name),
      size: (a, b) => (this.sizes[b.path] ?? 0) - (this.sizes[a.path] ?? 0),
      newest: (a, b) => b.modified_ms - a.modified_ms
    };
    return this.items
      .filter(keep[filter])
      .filter(i => !query || [i.name, i.author, i.package_id, i.folder].some(v => v.toLowerCase().includes(query)))
      .sort(order[sort]);
  }

  private render(): void {
    const list = byId("lib-list");
    const rows = this.visible();
    const copies = this.copies();
    const top = list.scrollTop;
    if (rows.length === 0) {
      const empty = document.createElement("p");
      empty.className = "scmd-empty";
      empty.textContent = i18n.t(this.items.length === 0 ? "lib_empty" : "scmd_no_match");
      list.replaceChildren(empty);
    } else {
      list.replaceChildren(...rows.map(i => this.row(i, (copies.get(i.package_id) ?? 0) > 1)));
      list.scrollTop = top;
    }
    const total = Object.values(this.sizes).length ? ` · ${formatSize(this.items.reduce((s, i) => s + (this.sizes[i.path] ?? 0), 0))}` : "";
    byId("lib-count").textContent = `${rows.length} / ${this.items.length}${total}`;
    this.renderSelection();
  }

  private row(item: LibraryItem, duplicate: boolean): HTMLElement {
    const row = document.createElement("div");
    row.className = "lib-row";
    row.dataset.path = item.path;
    row.setAttribute("role", "option");
    row.setAttribute("aria-selected", String(this.selected.has(item.path)));

    const check = document.createElement("span");
    check.className = "lib-check";
    const info = document.createElement("div");
    info.className = "lib-info";
    const name = document.createElement("div");
    name.className = "lib-name";
    const title = document.createElement("strong");
    title.textContent = item.name;
    if (favorites.has(item.package_id)) name.append(favoriteStar());
    name.append(title);
    const badge = (key: string, hint: string, info = false) => {
      const b = document.createElement("span");
      b.className = info ? "lib-badge is-info" : "lib-badge";
      b.textContent = i18n.t(key);
      b.title = hint;
      name.append(b);
    };
    if (duplicate) badge("lib_badge_duplicate", i18n.t("issue_duplicate_help"));
    if (this.isOutdated(item)) badge("lib_badge_outdated", i18n.t("workshop_outdated"), true);
    if (this.records[item.workshop_id]?.available === false) badge("lib_badge_removed", i18n.t("workshop_removed"));
    const record = this.records[item.workshop_id];
    if (needsNewerGame(item.supported_versions, this.game)) {
      badge("badge_newer_game", i18n.t("launch_newer_hint").replace("{game}", this.game));
      name.lastElementChild!.textContent = i18n.t("badge_newer_game").replace("{v}", newestVersion(item.supported_versions));
    }
    if (isScenario(record)) badge("lib_badge_scenario", i18n.t("guard_scenario"));
    else if (item.problem) badge("lib_badge_broken", item.problem);
    if (isDlcModId(item.package_id)) badge("lib_badge_dlc", i18n.t("issue_dlc_place_help"));
    const meta = document.createElement("div");
    meta.className = "lib-meta";
    // Kopyaları ayırt eden çoğu zaman Atölyedeki başlıktır ("[Deprecated] …" gibi).
    const steamTitle = record?.title && record.title !== item.name ? `Steam: ${record.title}` : "";
    meta.textContent = [steamTitle, item.version && `v${item.version}`, item.author, item.package_id, item.folder !== item.package_id ? item.folder : "", item.supported_versions.join(", ")]
      .filter(Boolean)
      .join(" · ");
    info.append(name, meta);

    const size = document.createElement("span");
    size.className = "lib-size";
    size.textContent = item.path in this.sizes ? formatSize(this.sizes[item.path]) : "…";
    row.append(check, info, size, this.iconButton("folder", FOLDER, "reports_open_folder"));
    const page = this.iconButton("page", LINK_ICON, "open_mod_page");
    page.classList.toggle("invisible", !item.workshop_id);
    row.append(page);
    return row;
  }

  private iconButton(action: string, icon: string, titleKey: string): HTMLButtonElement {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "lib-icon";
    b.dataset.action = action;
    b.innerHTML = icon;
    b.title = i18n.t(titleKey);
    return b;
  }

  private onRowClick(e: MouseEvent): void {
    const target = e.target as HTMLElement;
    const path = target.closest<HTMLElement>(".lib-row")?.dataset.path;
    if (!path) return;
    const action = target.closest<HTMLElement>("[data-action]")?.dataset.action;
    if (action === "folder") {
      void revealItemInDir(path).catch(err => Toast.show(String(err), "error"));
      return;
    }
    if (action === "page") {
      void openModPage("", this.items.find(i => i.path === path)?.workshop_id);
      return;
    }
    const rows = this.visible().map(i => i.path);
    if (e.shiftKey && this.anchor && rows.includes(this.anchor)) {
      const [a, b] = [rows.indexOf(this.anchor), rows.indexOf(path)].sort((x, y) => x - y);
      rows.slice(a, b + 1).forEach(p => this.selected.add(p));
    } else {
      if (!this.selected.delete(path)) this.selected.add(path);
      this.anchor = path;
    }
    this.renderSelection();
  }

  private toggleAll(): void {
    const rows = this.visible().map(i => i.path);
    const all = rows.every(p => this.selected.has(p));
    rows.forEach(p => (all ? this.selected.delete(p) : this.selected.add(p)));
    this.renderSelection();
  }

  private renderSelection(): void {
    document.querySelectorAll<HTMLElement>("#lib-list .lib-row").forEach(r =>
      r.setAttribute("aria-selected", String(this.selected.has(r.dataset.path ?? ""))));
    const chosen = this.chosen();
    byId("lib-selection").toggleAttribute("inert", chosen.length === 0);
    byId("lib-selection").classList.toggle("is-empty", chosen.length === 0);
    const size = chosen.reduce((s, i) => s + (this.sizes[i.path] ?? 0), 0);
    byId("lib-selected").textContent = chosen.length === 0
      ? i18n.t("lib_select_hint")
      : `${i18n.t("selected_count").replace("{n}", String(chosen.length))} · ${formatSize(size)}`;
    byId("lib-export").textContent = i18n.t("lib_export");
    byId("lib-update").hidden = !chosen.some(i => i.workshop_id);
    byId("lib-favorite").textContent = i18n.t(chosen.length > 0 && chosen.every(i => favorites.has(i.package_id)) ? "favorite_remove" : "favorite_add")
      .toLocaleUpperCase(i18n.getCurrentLang());
  }

  private chosen(): LibraryItem[] {
    return this.items.filter(i => this.selected.has(i.path));
  }

  private sendIds(event: string, extra: Record<string, unknown> = {}): void {
    const ids = [...new Set(this.chosen().map(i => i.package_id).filter(Boolean))];
    if (ids.length > 0) void emit(event, { ids, ...extra });
  }

  private async group(): Promise<void> {
    const name = await promptGroupName(i18n.t("lib_group"));
    if (name) this.sendIds("library-group", { name });
  }

  private async pick(directory: boolean): Promise<void> {
    const picked = await open({
      directory,
      multiple: true,
      ...(directory ? {} : { filters: [{ name: "ZIP", extensions: ["zip", "rimui"] }] })
    });
    if (picked) await importMods([picked].flat(), this.handlers);
  }

  private async export(): Promise<void> {
    const chosen = this.chosen();
    const target = await save({
      defaultPath: chosen.length === 1 ? `${chosen[0].name.replace(/[\\/:*?"<>|]/g, " ").trim()}.zip` : "RimUI-modlar.zip",
      filters: [{ name: "ZIP", extensions: ["zip"] }]
    });
    if (!target) return;
    const bar = byId("lib-selection");
    bar.toggleAttribute("inert", true);
    try {
      await LibraryService.export(chosen.map(i => i.path), target);
      Toast.show(i18n.t("lib_exported").replace("{n}", String(chosen.length)), "success");
      void revealItemInDir(target).catch(() => {});
    } catch (err) {
      Toast.show(`${i18n.t("lib_export_failed")}: ${err}`, "error");
    } finally {
      this.renderSelection();
    }
  }

  private async remove(): Promise<void> {
    const chosen = this.chosen();
    if (!(await confirmDelete(i18n.t("lib_delete_confirm").replace("{n}", String(chosen.length))))) return;
    try {
      const failed = await LibraryService.remove(chosen.map(i => i.path));
      failed.forEach(([, reason]) => Toast.show(reason, "error"));
      const done = chosen.length - failed.length;
      if (done > 0) Toast.show(i18n.t("lib_deleted").replace("{n}", String(done)), "success");
    } catch (err) {
      Toast.show(String(err), "error");
    }
    await this.changed();
  }
}
