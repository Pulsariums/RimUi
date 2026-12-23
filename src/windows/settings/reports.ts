import { invoke } from "@tauri-apps/api/core";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { Toast } from "../../components/shared/Toast";
import { i18n } from "../../services/i18nService";
import { ModService } from "../../services/modService";
import { emit } from "@tauri-apps/api/event";
import { confirmDelete } from "../../components/shared/ConfirmModal";
import { gameVersion, needsNewerGame, newestVersion } from "../../services/gameVersion";
import { LibraryService, openModPage, type LibraryItem } from "../../services/libraryService";
import { fetchWorkshopRecords, formatDate as formatDay, installedTime, isOutdated, isScenario, type WorkshopRecord } from "../../services/workshopRecords";
import { downloadMod } from "../../ui/downloadMod";
import { findReplacements, replaceMod, type Replacement } from "../../ui/replaceMod";
import { settingsStore } from "../../store/settingsStore";
import { isDlcModId, normalizeModId } from "../../utils/modId";
import { ScenarioService } from "../../services/scenarioService";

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
  active: boolean;
}

/** Kurulu bütün modlar; o oyunda hangilerinin açık olduğunu kayıtla saklanan liste söyler. */
async function findMods(): Promise<ModRef[]> {
  const s = settingsStore.getSettings();
  if (!s.rimworld_mods_path || !s.db_path) return [];
  const mods = await ModService.scanMods(s.rimworld_mods_path, s.db_path);
  const active = s.rimworld_config_path
    ? await ModService.readModsConfig(s.rimworld_config_path).then(c => new Set(c.active_mods.map(normalizeModId)), () => null)
    : null;
  return mods
    .filter(m => !m.isDead && m.dir_path)
    .map(({ package_id, name, dir_path }) => ({
      package_id, name, dir_path,
      active: !active || active.size <= 1 || active.has(normalizeModId(package_id))
    }));
}

type Level = "critical" | "important" | "minor" | "harmless";
const LEVELS: Level[] = ["critical", "important", "minor", "harmless"];

/** Hatanın oyuna etkisi. Burada olmayan tür "minor" sayılır: oyun çalışır, modun bir parçası çalışmaz. */
const LEVEL_OF: Record<string, Level> = {
  // Oyun açılmaz veya kapanır.
  mods_reset: "critical", memory: "critical", disk: "critical", graphics: "critical", native_crash: "critical",
  // Oynanışı yavaşlatır, bozar veya kayıttan içerik kaybettirir.
  runtime: "important", save: "important", dlc_files: "important", dlc_blocked: "important",
  // Yapılacak bir şey yok.
  odd_id: "harmless", texture: "harmless", about_note: "harmless"
};
const levelOf = (kinds: string[]): Level =>
  LEVELS[Math.min(...kinds.map(k => LEVELS.indexOf(LEVEL_OF[k] ?? "minor")))];

/** Suçlusu belli değilse yarı yarıya kapatarak aranacak türler. */
const SEARCHABLE = ["dlc_blocked", "runtime", "startup", "outdated", "native_crash", "patch"];
/** Mod kapalıyken de yazılan türler; kapatmak çözüm değildir. */
const NOT_ABOUT_LIST = ["duplicate", "bad_about", "odd_id"];

async function showAnalysis(page: HTMLElement, report: Report): Promise<void> {
  const back = el("button", "report-back", `← ${i18n.t("reports_back")}`);
  back.type = "button";
  back.addEventListener("click", () => void showList(page));
  const body = el("div", "report-body");
  body.append(el("p", "report-hint", i18n.t("reports_working")));
  page.replaceChildren(back, header(`${i18n.t(`reports_kind_${report.kind}`)} · ${formatDate(report.modified_ms)}`), body);

  let result: Analysis;
  let mods: ModRef[];
  let disk: Disk;
  try {
    mods = await findMods();
    [result, disk] = await Promise.all([invoke<Analysis>("analyze_game_log", { id: report.id, mods }), readFolders()]);
  } catch (err) {
    body.replaceChildren(el("p", "report-empty", String(err)));
    return;
  }

  const view: View = { body, report, result, mods, disk, dropped: new Set(), reload: async () => {
    await emit("mods-library-changed", {});
    view.disk = { ...view.disk, ...(await readFolders()) };
    render(view);
    await addSteam(view);
  } };
  render(view);
  // Kartlar Steam'i beklemez; güncelleme ve yerini alan mod bilgisi gelince eklenir.
  await addSteam(view);
}

/** Diskteki modlar ve Steam'in onlar için söyledikleri; kartların çözümü bundan çıkar. */
interface Disk {
  items: LibraryItem[];
  game: string;
  records: Record<string, WorkshopRecord>;
  replacements: Record<string, Replacement>;
}

interface View {
  body: HTMLElement;
  report: Report;
  result: Analysis;
  mods: ModRef[];
  disk: Disk;
  /** Bu sayfadan listeden çıkarılanlar. */
  dropped: Set<string>;
  /** Diski yeniden okur; bir düğme bir şeyi değiştirdiğinde çağrılır. */
  reload: () => Promise<void>;
}

async function readFolders(): Promise<Disk> {
  const [items, game] = await Promise.all([LibraryService.list().catch(() => [] as LibraryItem[]), gameVersion()]);
  return { items, game, records: {}, replacements: {} };
}

async function addSteam(view: View): Promise<void> {
  const ids = view.disk.items.map(i => i.workshop_id);
  const [records, replacements] = await Promise.all([
    fetchWorkshopRecords(ids).catch(() => ({}) as Record<string, WorkshopRecord>),
    findReplacements(ids)
  ]);
  view.disk = { ...view.disk, records, replacements };
  if (view.body.isConnected) render(view);
}

function render(view: View): void {
  const { body, result } = view;
  const facts = [
    result.game_version ? `RimWorld ${result.game_version}` : "",
    i18n.t("reports_issue_count").replace("{n}", String(result.issues.length)),
    result.truncated ? i18n.t("reports_truncated") : ""
  ].filter(Boolean);
  if (result.issues.length === 0) {
    body.replaceChildren(el("p", "report-hint", facts.join(" · ")), el("p", "report-empty", i18n.t("reports_clean")));
    return;
  }

  const cards: Record<Level | "done", HTMLElement[]> = { critical: [], important: [], minor: [], harmless: [], done: [] };
  for (const suspect of result.suspects) {
    const { box, done } = suspectCard(view, suspect);
    cards[done ? "done" : levelOf(suspect.kinds)].push(box);
  }
  // Bir moda bağlanamayanlar; oyunu durduran nedenlerde (bellek, disk…) zaten mod aranmaz.
  const general = result.issues.filter(i => i.mods.length === 0);
  for (const kind of new Set(general.map(i => i.kind))) {
    const level = levelOf([kind]);
    const note = level === "critical" || kind === "about_note" ? "" : i18n.t("reports_unassigned");
    const box = card(i18n.t(`issue_${kind}`), note, [kind], general.filter(i => i.kind === kind));
    if (SEARCHABLE.includes(kind)) {
      const row = el("div", "report-copy-actions report-card-actions");
      row.append(button("menu_bisect", level === "minor" ? "" : "is-primary", openSearch));
      box.querySelector(".report-raw")?.before(row);
    }
    cards[level].push(box);
  }

  const sections = [...LEVELS, "done" as const].filter(l => cards[l].length > 0).flatMap(l => {
    const title = el("h3", "report-section", `${i18n.t(`reports_level_${l}`)} (${cards[l].length})`);
    title.dataset.level = l;
    return [title, el("p", "report-section-hint", i18n.t(`reports_level_${l}_hint`)), ...cards[l]];
  });
  const calm = cards.critical.length + cards.important.length === 0;
  body.replaceChildren(
    el("p", "report-hint", facts.join(" · ")),
    ...(calm ? [el("p", "report-all-done", i18n.t("reports_calm"))] : []),
    ...sections
  );
}

const samePath = (a: string, b: string) => a.replace(/\\/g, "/").toLowerCase() === b.replace(/\\/g, "/").toLowerCase();

const openSearch = () => emit("open-bisect", {});

function button(label: string, className: string, run: () => Promise<unknown>): HTMLButtonElement {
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
  return b;
}

/** Kopyalardan tutulacak olan: önce bu oyunda çalışan, sonra Atölyede duran, sonra en yeni. */
function bestCopy(items: LibraryItem[], disk: Disk): LibraryItem {
  const rank = (i: LibraryItem): number[] => {
    const record = disk.records[i.workshop_id] as WorkshopRecord | undefined;
    return [
      Number(!disk.game || i.supported_versions.includes(disk.game)),
      Number(record?.available !== false),
      record?.time_updated || i.modified_ms / 1000
    ];
  };
  return [...items].sort((a, b) => {
    const [x, y] = [rank(a), rank(b)];
    return y[0] - x[0] || y[1] - x[1] || y[2] - x[2];
  })[0];
}

/** Modun hataları, diskteki hâli ve çözümü. Sorun kayıttan sonra giderildiyse kart "halledildi" olur. */
function suspectCard(view: View, suspect: Suspect): { box: HTMLElement; done: boolean } {
  const { disk, result, report, mods, dropped } = view;
  const id = normalizeModId(suspect.id);
  const installed = mods.find(m => normalizeModId(m.package_id) === id);
  const issues = result.issues.filter(i => i.mods.includes(suspect.id));
  const has = (kind: string) => suspect.kinds.includes(kind);
  const folders = [...new Set(issues
    .filter(i => i.kind === "duplicate")
    .flatMap(i => i.detail.split("\n").map(l => l.trim()).filter(l => /^([A-Za-z]:[\\/]|\/)/.test(l))))];
  // Paket kimliğinden, kimliği yoksa kayıtta yazan addan ya da klasörden bulunur.
  const items = disk.items.filter(i =>
    folders.length > 0
      ? folders.some(f => samePath(f, i.path))
      : (!!i.package_id && normalizeModId(i.package_id) === id) || [i.name, i.folder].includes(suspect.name));
  const dlc = isDlcModId(suspect.id);
  const scenario = items.some(i => i.scenario || isScenario(disk.records[i.workshop_id]));
  const wrongGame = items.length > 0 && items.every(i => needsNewerGame(i.supported_versions, disk.game));
  const aboutFiles = suspect.kinds.every(k => NOT_ABOUT_LIST.includes(k));

  const outcome =
    dropped.has(id) ? "reports_done_dropped"
    : has("duplicate") && aboutFiles && items.length < 2 ? "reports_done_removed"
    : has("bad_about") && aboutFiles && items.length === 0 ? "reports_done_removed"
    : !aboutFiles && installed && !installed.active ? "reports_done_inactive"
    : !aboutFiles && !installed && items.length === 0 && suspect.installed ? "reports_done_removed"
    : !dlc && !scenario && !has("duplicate") && items.length > 0 && items.every(i => i.modified_ms > report.modified_ms) ? "reports_done_changed"
    : "";

  // Aynı satırın diskteki duruma göre daha doğru açıklaması.
  const texts: Record<string, string> = {};
  if (scenario) texts.bad_about = "issue_scenario";
  if (wrongGame) texts.outdated = "issue_newer_game";
  // Kopya ve bozuk modlar diskte vardır; "listende yok" notu yalnız gerçekten olmayan modlar içindir.
  const known = suspect.installed || !!installed || suspect.kinds.some(k => NOT_ABOUT_LIST.includes(k));
  const title = installed?.name ?? (scenario ? disk.records[items[0].workshop_id]?.title || items[0].name : suspect.name);
  const box = card(title, known ? "" : i18n.t("reports_not_installed"), suspect.kinds, issues, texts);
  const raw = box.querySelector(".report-raw");
  if (outcome) {
    box.classList.add("is-done");
    raw?.before(el("p", "report-card-done", i18n.t(outcome)));
    return { box, done: true };
  }

  const drop = async () => {
    await emit("library-deactivate", { ids: [suspect.id] });
    dropped.add(id);
    render(view);
  };
  const keep = items.length > 1 ? bestCopy(items, disk) : null;
  const active = !!installed?.active;
  for (const item of items) raw?.before(itemRow(view, item, { keep, active, wrongGame, dlc, drop }));
  if (items.length === 0 && (active || has("dlc_blocked"))) {
    const row = el("div", "report-copy-actions report-card-actions");
    if (has("dlc_blocked")) row.append(button("menu_bisect", "is-primary", openSearch));
    if (active) row.append(button("mod_deactivate", "", drop));
    if (installed) row.append(button("reports_open_folder", "", () => revealItemInDir(installed.dir_path)));
    raw?.before(row);
  } else if (has("dlc_blocked")) {
    const row = el("div", "report-copy-actions report-card-actions");
    row.append(button("menu_bisect", "is-primary", openSearch));
    raw?.before(row);
  }
  return { box, done: false };
}

interface RowContext {
  /** Kopya varsa tutulması önerilen. */
  keep: LibraryItem | null;
  active: boolean;
  /** İnen sürüm oyunun daha yeni bir sürümü için; yeniden indirmek çözmez. */
  wrongGame: boolean;
  dlc: boolean;
  drop: () => Promise<void>;
}

/** Diskteki bir klasör: ne olduğu, onunla yapılabilecekler ve öne çıkan tek çözüm. */
function itemRow({ disk, reload }: View, item: LibraryItem, { keep, active, wrongGame, dlc, drop }: RowContext): HTMLElement {
  const row = el("div", "report-copy");
  const info = el("div", "report-copy-info");
  const record = disk.records[item.workshop_id] as WorkshopRecord | undefined;
  const scenario = item.scenario || isScenario(record);
  const outdated = !scenario && !wrongGame && isOutdated(record, item.modified_ms);
  const next = disk.replacements[item.workshop_id] as Replacement | undefined;
  const newest = newestVersion(item.supported_versions);
  info.append(
    [
      record?.title || item.name,
      item.version ? `v${item.version}` : keep ? i18n.t("reports_no_version") : "",
      newest ? `RimWorld ${newest}` : "",
      `${i18n.t("reports_copy_date")} ${formatDay(record ? installedTime(record, item.modified_ms) : item.modified_ms / 1000, i18n.getCurrentLang())}`
    ].filter(Boolean).join(" · "),
    el("small", "", item.path)
  );
  const notes = [
    keep ? i18n.t(keep === item ? "reports_keep_this" : "reports_delete_this") : "",
    outdated ? i18n.t("workshop_outdated") : "",
    record?.available === false ? i18n.t("workshop_removed") : "",
    next ? i18n.t("replace_by").replace("{name}", next.name).replace("{author}", next.author) : ""
  ].filter(Boolean);
  if (notes.length > 0) info.append(el("p", "report-copy-note", notes.map(n => n.replace(/\.$/, "")).join(" · ")));

  const actions = el("div", "report-copy-actions");
  // Öne çıkan düğme tektir: kartın önerdiği çözüm.
  const best = scenario ? "move" : keep ? (keep === item ? "" : "delete") : next ? "replace" : outdated ? "update" : "";
  const act = (key: string, label: string, run: () => Promise<unknown>, className = "") =>
    actions.append(button(label, best === key ? "is-primary" : className, run));
  if (scenario) act("move", "scenario_place", async () => {
    const name = await ScenarioService.place(item.path);
    if (name) Toast.show(i18n.t("scenario_placed").replace("{name}", name), "success");
    await reload();
  });
  if (next) act("replace", "replace_action", async () => {
    if (await replaceMod({ name: item.name, package_id: item.package_id, path: item.path }, next)) await reload();
  });
  if (item.workshop_id && !scenario && !wrongGame && !dlc && record?.available !== false) {
    act("update", outdated ? "menu_update_mod" : "menu_redownload", async () => {
      if (await downloadMod(item.workshop_id, item.name)) await reload();
    });
  }
  if (active && !keep) act("drop", "mod_deactivate", drop);
  if (item.workshop_id) act("page", "detail_workshop_open", () => openModPage("", item.workshop_id));
  act("folder", "reports_open_folder", () => revealItemInDir(item.path));
  if (!dlc) act("delete", "lib_delete", async () => {
    if (!(await confirmDelete(i18n.t("lib_delete_confirm").replace("{n}", "1")))) return;
    const [failed] = await LibraryService.remove([item.path]);
    if (failed) throw new Error(failed[1]);
    await reload();
  }, "is-danger");
  row.append(info, actions);
  return row;
}

/** Başlık, her hata türünün açıklaması ve istenirse açılan ham kayıt. */
function card(title: string, note: string, kinds: string[], issues: Issue[], texts: Record<string, string> = {}): HTMLElement {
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
    const key = texts[kind] ?? `issue_${kind}`;
    const name = i18n.t(key);
    if (name !== title) line.append(el("b", "", `${name}. `));
    line.append(i18n.t(`${key}_help`));
    box.append(line);
  }

  const raw = el("details", "report-raw");
  raw.append(el("summary", "", i18n.t("reports_show_raw").replace("{n}", String(issues.length))));
  for (const issue of issues.slice(0, 20)) raw.append(el("pre", "", issue.detail || issue.message));
  box.append(raw);
  return box;
}
