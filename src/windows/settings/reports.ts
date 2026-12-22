import { invoke } from "@tauri-apps/api/core";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { Toast } from "../../components/shared/Toast";
import { i18n } from "../../services/i18nService";
import { ModService } from "../../services/modService";
import { emit } from "@tauri-apps/api/event";
import { confirmDelete } from "../../components/shared/ConfirmModal";
import { newestVersion } from "../../services/gameVersion";
import { LibraryService, openModPage, type LibraryItem } from "../../services/libraryService";
import { fetchWorkshopRecords, formatDate as formatDay, installedTime, isOutdated, isScenario, type WorkshopRecord } from "../../services/workshopRecords";
import { downloadMod } from "../../ui/downloadMod";
import { findReplacements, replaceMod, type Replacement } from "../../ui/replaceMod";
import { settingsStore } from "../../store/settingsStore";
import { normalizeModId } from "../../utils/modId";

interface Report {
  id: string;
  kind: "current" | "previous" | "crash" | "archived";
  modified_ms: number;
  size: number;
}

interface Issue {
  kind: string;
  message: string;
  detail: string;
  count: number;
  mods: string[];
}

interface Suspect {
  id: string;
  name: string;
  installed: boolean;
  kinds: string[];
  count: number;
}

interface Analysis {
  game_version: string | null;
  truncated: boolean;
  suspects: Suspect[];
  issues: Issue[];
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

const formatDate = (ms: number): string =>
  new Date(ms).toLocaleString(i18n.getCurrentLang(), { dateStyle: "medium", timeStyle: "short" });

const formatSize = (bytes: number): string =>
  bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;

/** Ayarlar > Hatalar: oyunun hata kayıtlarını listeler, seçileni çözümleyip sorumlu modları açıklar. */
export async function renderReports(host: HTMLElement): Promise<void> {
  // Sekme değişirse geç gelen sonuç başka sayfaya yazılmaz.
  const page = el("div", "");
  host.replaceChildren(page);
  await showList(page);
}

function header(title: string): HTMLElement {
  return el("h2", "report-title", title);
}

async function showList(page: HTMLElement): Promise<void> {
  const body = el("div", "report-list");
  page.replaceChildren(header(i18n.t("reports_title")), el("p", "report-hint", i18n.t("reports_hint")), body);
  let reports: Report[];
  try {
    reports = await invoke<Report[]>("list_game_logs");
  } catch (err) {
    body.append(el("p", "report-empty", String(err)));
    return;
  }
  if (reports.length === 0) {
    body.append(el("p", "report-empty", i18n.t("reports_empty")));
    return;
  }
  for (const report of reports) {
    const row = el("button", "report-row");
    row.type = "button";
    row.dataset.kind = report.kind;
    row.append(
      el("span", "report-row-kind", i18n.t(`reports_kind_${report.kind}`)),
      el("span", "report-row-date", formatDate(report.modified_ms)),
      el("span", "report-row-size", formatSize(report.size))
    );
    row.addEventListener("click", () => void showAnalysis(page, report));
    body.append(row);
  }
}

interface ModRef {
  package_id: string;
  name: string;
  dir_path: string;
}

/** Şüpheliler yalnız o an etkin modlar arasından aranır; liste okunamazsa hepsine bakılır. */
async function findMods(): Promise<{ active: ModRef[]; names: Map<string, string> }> {
  const s = settingsStore.getSettings();
  if (!s.rimworld_mods_path || !s.db_path) return { active: [], names: new Map() };
  const mods = await ModService.scanMods(s.rimworld_mods_path, s.db_path);
  const active = s.rimworld_config_path
    ? await ModService.readModsConfig(s.rimworld_config_path).then(c => new Set(c.active_mods.map(normalizeModId)), () => null)
    : null;
  const list = mods
    .filter(m => !m.isDead && m.dir_path && (!active || active.size <= 1 || active.has(normalizeModId(m.package_id))))
    .map(({ package_id, name, dir_path }) => ({ package_id, name, dir_path }));
  return { active: list, names: new Map(mods.map(m => [normalizeModId(m.package_id), m.name])) };
}

async function showAnalysis(page: HTMLElement, report: Report): Promise<void> {
  const back = el("button", "report-back", `← ${i18n.t("reports_back")}`);
  back.type = "button";
  back.addEventListener("click", () => void showList(page));
  const body = el("div", "report-body");
  body.append(el("p", "report-hint", i18n.t("reports_working")));
  page.replaceChildren(back, header(`${i18n.t(`reports_kind_${report.kind}`)} · ${formatDate(report.modified_ms)}`), body);

  let result: Analysis;
  let names = new Map<string, string>();
  let activeIds = new Set<string>();
  try {
    const mods = await findMods();
    names = mods.names;
    activeIds = new Set(mods.active.map(m => normalizeModId(m.package_id)));
    result = await invoke<Analysis>("analyze_game_log", { id: report.id, mods: mods.active });
  } catch (err) {
    body.replaceChildren(el("p", "report-empty", String(err)));
    return;
  }

  const facts = [
    result.game_version ? `RimWorld ${result.game_version}` : "",
    i18n.t("reports_issue_count").replace("{n}", String(result.issues.length)),
    result.truncated ? i18n.t("reports_truncated") : ""
  ].filter(Boolean);
  body.replaceChildren(el("p", "report-hint", facts.join(" · ")));
  if (result.issues.length === 0) {
    body.append(el("p", "report-empty", i18n.t("reports_clean")));
    return;
  }

  // Bir moda bağlanamayan ama oyunu durduran nedenler (bellek, disk, ekran kartı…) başta durur.
  const blocking = ["mods_reset", "memory", "disk", "graphics", "native_crash"];
  const general = result.issues.filter(i => i.mods.length === 0);
  const fatal = general.filter(i => blocking.includes(i.kind));
  for (const kind of new Set(fatal.map(i => i.kind))) {
    body.append(card(i18n.t(`issue_${kind}`), "", [kind], fatal.filter(i => i.kind === kind)));
  }

  if (result.suspects.length > 0) body.append(el("h3", "report-section", i18n.t("reports_suspects")));
  const waiting: ((disk: Disk) => void)[] = [];
  for (const s of result.suspects) {
    const known = names.get(normalizeModId(s.id));
    const issues = result.issues.filter(i => i.mods.includes(s.id));
    const folders = [...new Set(issues
      .filter(i => i.kind === "duplicate")
      .flatMap(i => i.detail.split("\n").map(l => l.trim()).filter(l => /^([A-Za-z]:[\\/]|\/)/.test(l))))];
    // Kopya ve bozuk modlar diskte vardır; "listende yok" notu yalnız gerçekten olmayan modlar içindir.
    const onDisk = s.installed || !!known || s.kinds.some(k => k === "duplicate" || k === "bad_about");
    const box = card(known ?? s.name, onDisk ? "" : i18n.t("reports_not_installed"), s.kinds, issues);
    const actions = el("div", "");
    box.querySelector(".report-raw")?.before(actions);
    body.append(box);
    waiting.push(disk => {
      renderActions(actions, s, folders, disk, activeIds.has(normalizeModId(s.id)));
      // Senaryonun tanıtım dosyasında mod kimliği hiç olmaz; bozuk değildir.
      if (s.kinds.length === 1 && s.kinds[0] === "bad_about" && itemsOf(disk, s, folders).some(i => isScenario(disk.records[i.workshop_id]))) {
        box.querySelector(".report-card-text")?.replaceChildren(i18n.t("issue_scenario_help"));
      }
    });
  }
  // Steam yanıtı beklenirken hata açıklamaları okunabilsin.
  if (waiting.length > 0) void readDisk().then(disk => waiting.forEach(fill => fill(disk)));

  const minor = general.filter(i => i.kind === "about_note");
  const rest = general.filter(i => !blocking.includes(i.kind) && i.kind !== "about_note");
  if (rest.length > 0) body.append(el("h3", "report-section", i18n.t("reports_unassigned")));
  for (const kind of new Set(rest.map(i => i.kind))) {
    body.append(card(i18n.t(`issue_${kind}`), "", [kind], rest.filter(i => i.kind === kind)));
  }
  if (minor.length > 0) {
    body.append(el("h3", "report-section", i18n.t("reports_minor")));
    body.append(card(i18n.t("issue_about_note"), "", ["about_note"], minor));
  }
}

/** Diskteki modlar ve Steam'in onlar için söyledikleri; kartlardaki düğmeler bundan çıkar. */
interface Disk {
  items: LibraryItem[];
  records: Record<string, WorkshopRecord>;
  replacements: Record<string, Replacement>;
}

async function readDisk(): Promise<Disk> {
  const items = await LibraryService.list().catch(() => [] as LibraryItem[]);
  const ids = items.map(i => i.workshop_id);
  const [records, replacements] = await Promise.all([fetchWorkshopRecords(ids).catch(() => ({})), findReplacements(ids)]);
  return { items, records, replacements };
}

const samePath = (a: string, b: string) => a.replace(/\\/g, "/").toLowerCase() === b.replace(/\\/g, "/").toLowerCase();

/** Kartın modu: paket kimliğinden, kimliği yoksa kayıtta yazan addan ya da klasörden bulunur. */
const itemsOf = (disk: Disk, suspect: Suspect, folders: string[]): LibraryItem[] =>
  disk.items.filter(i =>
    folders.length > 0
      ? folders.some(f => samePath(f, i.path))
      : (!!i.package_id && normalizeModId(i.package_id) === normalizeModId(suspect.id)) || [i.name, i.folder].includes(suspect.name)
  );

/** Her kopya için bir satır: ne olduğu ve onunla yapılabilecekler. Kayıttaki klasör silinmişse söylenir. */
function renderActions(host: HTMLElement, suspect: Suspect, folders: string[], disk: Disk, active: boolean): void {
  const refresh = async () => {
    await emit("mods-library-changed", {});
    renderActions(host, suspect, folders, await readDisk(), active);
  };
  const items = itemsOf(disk, suspect, folders);
  const lang = i18n.getCurrentLang();
  const rows = items.map(item => {
    const row = el("div", "report-copy");
    const info = el("div", "report-copy-info");
    const record = disk.records[item.workshop_id] as WorkshopRecord | undefined;
    const scenario = isScenario(record);
    const outdated = isOutdated(record, item.modified_ms);
    const newest = newestVersion(item.supported_versions);
    info.append(
      [
        record?.title || item.name,
        item.version ? `v${item.version}` : items.length > 1 ? i18n.t("reports_no_version") : "",
        newest ? `RimWorld ${newest}` : "",
        `${i18n.t("reports_copy_date")} ${formatDay(record ? installedTime(record, item.modified_ms) : item.modified_ms / 1000, lang)}`
      ].filter(Boolean).join(" · "),
      el("small", "", item.path)
    );
    const notes = [
      outdated && !scenario ? i18n.t("workshop_outdated") : "",
      record?.available === false ? i18n.t("workshop_removed") : ""
    ].filter(Boolean);
    if (notes.length > 0) info.append(el("p", "report-copy-note", notes.join(" ")));

    const actions = el("div", "report-copy-actions");
    const act = (label: string, className: string, run: () => Promise<unknown>) => {
      const b = el("button", `lib-act ${className}`, i18n.t(label));
      b.type = "button";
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
      return b;
    };
    const next = disk.replacements[item.workshop_id] as Replacement | undefined;
    if (next) {
      info.append(el("p", "report-copy-note", i18n.t("replace_by").replace("{name}", next.name).replace("{author}", next.author)));
      act("replace_action", "is-primary", async () => {
        if (await replaceMod({ name: item.name, package_id: item.package_id, path: item.path }, next)) await refresh();
      });
    }
    if (item.workshop_id && !scenario && record?.available !== false) {
      act(outdated ? "menu_update_mod" : "menu_redownload", outdated && !next ? "is-primary" : "", async () => {
        if (await downloadMod(item.workshop_id, item.name)) await refresh();
      });
    }
    if (active && item.package_id) act("mod_deactivate", "", () => emit("library-deactivate", { ids: [item.package_id] }));
    if (item.workshop_id) act("detail_workshop_open", "", () => openModPage("", item.workshop_id));
    act("reports_open_folder", "", () => revealItemInDir(item.path));
    act("lib_delete", "is-danger", async () => {
      if (!(await confirmDelete(i18n.t("lib_delete_confirm").replace("{n}", "1")))) return;
      const [failed] = await LibraryService.remove([item.path]);
      if (failed) throw new Error(failed[1]);
      await refresh();
    });
    row.append(info, actions);
    return row;
  });
  for (const folder of folders.filter(f => !items.some(i => samePath(f, i.path)))) {
    const row = el("div", "report-copy is-gone");
    const info = el("div", "report-copy-info", i18n.t("reports_copy_gone"));
    info.append(el("small", "", folder));
    row.append(info);
    rows.push(row);
  }
  // Az önce silinen mod: kayıtta adı durur, klasörü yoktur.
  if (rows.length === 0 && host.childElementCount > 0) rows.push(el("div", "report-copy is-gone", i18n.t("reports_copy_gone")));
  host.replaceChildren(...rows);
}

/** Başlık, her hata türünün açıklaması ve istenirse açılan ham kayıt. */
function card(title: string, note: string, kinds: string[], issues: Issue[]): HTMLElement {
  const box = el("section", "report-card");
  const head = el("div", "report-card-head");
  const total = issues.reduce((sum, i) => sum + i.count, 0);
  head.append(el("strong", "report-card-name", title));
  if (note) head.append(el("span", "report-card-note", note));
  head.append(el("span", "report-card-count", i18n.t("reports_times").replace("{n}", String(total))));
  box.append(head);

  for (const kind of kinds) {
    const line = el("p", "report-card-text");
    line.dataset.kind = kind;
    const name = i18n.t(`issue_${kind}`);
    if (name !== title) line.append(el("b", "", `${name}. `));
    line.append(i18n.t(`issue_${kind}_help`));
    box.append(line);
  }

  const raw = el("details", "report-raw");
  raw.append(el("summary", "", i18n.t("reports_show_raw").replace("{n}", String(issues.length))));
  for (const issue of issues.slice(0, 20)) raw.append(el("pre", "", issue.detail || issue.message));
  box.append(raw);
  return box;
}
