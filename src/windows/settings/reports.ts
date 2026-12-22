import { invoke } from "@tauri-apps/api/core";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { Toast } from "../../components/shared/Toast";
import { i18n } from "../../services/i18nService";
import { ModService } from "../../services/modService";
import { emit } from "@tauri-apps/api/event";
import { confirmDelete } from "../../components/shared/ConfirmModal";
import { LibraryService, type LibraryItem } from "../../services/libraryService";
import { fetchWorkshopRecords, formatDate as formatDay, type WorkshopRecord } from "../../services/workshopRecords";
import { windowManager } from "../../services/windowManager";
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
  try {
    const mods = await findMods();
    names = mods.names;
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
  for (const s of result.suspects) {
    const known = names.get(normalizeModId(s.id));
    // Kopya ve bozuk modlar diskte vardır; "listende yok" notu yalnız gerçekten olmayan modlar içindir.
    const onDisk = s.installed || !!known || s.kinds.some(k => k === "duplicate" || k === "bad_about");
    body.append(card(known ?? s.name, onDisk ? "" : i18n.t("reports_not_installed"), s.kinds, result.issues.filter(i => i.mods.includes(s.id))));
  }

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

/** Modun kopyaları: hangisinin kalacağına karar vermek için sürüm, tarih ve Atölye başlığı; yanında silme. */
async function showCopies(host: HTMLElement, folders: string[]): Promise<void> {
  const same = (a: string, b: string) => a.replace(/\\/g, "/").toLowerCase() === b.replace(/\\/g, "/").toLowerCase();
  let items: LibraryItem[] = [];
  let records: Record<string, WorkshopRecord> = {};
  try {
    items = (await LibraryService.list()).filter(i => folders.some(f => same(f, i.path)));
    records = await fetchWorkshopRecords(items.map(i => i.workshop_id));
  } catch (err) {
    console.warn("Kopya bilgisi eksik:", err);
  }
  const lang = i18n.getCurrentLang();
  for (const folder of folders) {
    const item = items.find(i => same(folder, i.path));
    const row = el("div", "report-copy");
    const info = el("div", "report-copy-info");
    const record = item && records[item.workshop_id];
    const newest = item && [...item.supported_versions].pop();
    info.append(
      item
        ? [
            record?.title || item.name,
            item.version ? `v${item.version}` : i18n.t("reports_no_version"),
            newest ? `RimWorld ${newest}` : "",
            `${i18n.t("reports_copy_date")} ${formatDay(record?.installed_version || item.modified_ms / 1000, lang)}`
          ].filter(Boolean).join(" · ")
        : i18n.t("reports_copy_gone"),
      el("small", "", folder)
    );
    row.append(info);
    row.classList.toggle("is-gone", !item);
    if (item) {
      const show = el("button", "lib-act", i18n.t("reports_open_folder"));
      show.type = "button";
      show.addEventListener("click", () => void revealItemInDir(item.path).catch(err => Toast.show(String(err), "error")));
      const remove = el("button", "lib-act is-danger", i18n.t("lib_delete"));
      remove.type = "button";
      remove.addEventListener("click", async () => {
        if (!(await confirmDelete(i18n.t("lib_delete_confirm").replace("{n}", "1")))) return;
        try {
          const [failed] = await LibraryService.remove([item.path]);
          if (failed) throw new Error(failed[1]);
          await emit("mods-library-changed", {});
          host.replaceChildren();
          await showCopies(host, folders);
        } catch (err) {
          Toast.show(err instanceof Error ? err.message : String(err), "error");
        }
      });
      row.append(show, remove);
    }
    host.append(row);
  }
}

/** Kütüphanede çözülebilen türler ve orada açılacak süzgeç. */
const LIBRARY_FILTER: Record<string, string> = { duplicate: "duplicate", bad_about: "broken", newer_game: "newer" };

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
    const name = i18n.t(`issue_${kind}`);
    if (name !== title) line.append(el("b", "", `${name}. `));
    line.append(i18n.t(`issue_${kind}_help`));
    box.append(line);
  }

  const folders = issues
    .filter(i => i.kind === "duplicate")
    .flatMap(i => i.detail.split("\n").map(l => l.trim()).filter(l => /^([A-Za-z]:[\\/]|\/)/.test(l)));
  if (folders.length > 0) {
    const copies = el("div", "");
    box.append(copies);
    void showCopies(copies, [...new Set(folders)]);
  }

  const filter = Object.entries(LIBRARY_FILTER).find(([kind]) => kinds.includes(kind))?.[1];
  if (filter) {
    const go = el("button", "lib-act report-go", i18n.t("reports_open_library"));
    go.type = "button";
    go.addEventListener("click", () => void windowManager.open("steamcmd", `installed:${filter}`));
    box.append(go);
  }

  const raw = el("details", "report-raw");
  raw.append(el("summary", "", i18n.t("reports_show_raw").replace("{n}", String(issues.length))));
  for (const issue of issues.slice(0, 20)) raw.append(el("pre", "", issue.detail || issue.message));
  box.append(raw);
  return box;
}
