import { formatDate, workshopUrl } from "../../services/workshopRecords";
import { gameErrors, type ModError } from "../../services/gameErrors";
import { needsNewerGame } from "../../services/gameVersion";
import { openModPage } from "../../services/libraryService";
import type { Replacement } from "../../services/replacements";
import { windowManager } from "../../services/windowManager";
import { UPDATE_ICON } from "../../ui/sourceIcons";
import { workshopStatus } from "./workshopStatus";
import { convertFileSrc } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Toast } from "../shared/Toast";
import { ModMetadata } from "../../types";
import { modStore } from "../../store";
import { i18n } from "../../services/i18nService";
import { normalizeModId } from "../../utils/modId";
import { renderModDescription } from "../../utils/modDescription";

const ICON_EMPTY = `<svg class="w-10 h-10 opacity-30 mb-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.5"><path stroke-linecap="round" stroke-linejoin="round" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"/></svg>`;
const ICON_LINK = `<svg class="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path stroke-linecap="round" stroke-linejoin="round" d="M13.828 10.172a4 4 0 010 5.656l-3 3a4 4 0 01-5.656-5.656l1.5-1.5M10.172 13.828a4 4 0 010-5.656l3-3a4 4 0 015.656 5.656l-1.5 1.5"/></svg>`;

export class ModDetailPanel {
  private container: HTMLElement;
  /** Şu anda detayı gösterilen mod (toggle sonrası paneli güncellemek için) */
  private currentMod: ModMetadata | null = null;

  constructor(containerId: string) {
    this.container = document.getElementById(containerId) as HTMLElement;
    if (!this.container) throw new Error(`Container ${containerId} not found`);

    // Tazeleme yeni kayıt üretir; panel aynı modun güncel kaydını gösterir.
    workshopStatus.subscribe(() => {
      if (this.currentMod) this.showMod(modStore.findMod(this.currentMod.package_id) ?? this.currentMod);
    });

    gameErrors.subscribe(() => this.refresh());

    // Store değişikliklerini dinle -> eğer bir mod seçiliyse paneli güncelle
    modStore.subscribeActiveMods(() => {
      if (this.currentMod) {
        this.showMod(this.currentMod);
      }
    });
  }

  /** Asset URL'ye dönüştür: Windows yolunu Tauri asset protokolüne çevir (v2 formatı) */
  public showMod(mod: ModMetadata): void {
    try {
      this.renderMod(mod);
      this.currentMod = mod;
    } catch (err) {
      // Önceki içeriği bırakma: panel doğrudan hata durumuna geçer.
      this.currentMod = null;
      this.renderError(err);
    }
  }

  /** Dil değişimi gibi dış etkenlerde seçili modun panelini yeniden çizer. */
  public refresh(): void {
    if (this.currentMod) this.showMod(this.currentMod);
  }

  private renderMod(mod: ModMetadata): void {
    const isActive = modStore
      .getActiveProfileMods()
      .some(id => normalizeModId(id) === normalizeModId(mod.package_id));

    // Eksik alanlara karşı varsayılanlar
    const supportedVersions = (mod as Partial<ModMetadata>).supported_versions ?? [];
    const dependencies = (mod as Partial<ModMetadata>).dependencies ?? [];

    this.container.replaceChildren();

    // Preview image — varsa göster (alt, setAttribute ile yazılır)
    if (mod.preview_path) {
      const previewWrap = document.createElement("div");
      previewWrap.className = "mod-preview-container";

      const previewImg = document.createElement("img");
      previewImg.className = "mod-preview-image";
      previewImg.src = convertFileSrc(mod.preview_path);
      previewImg.setAttribute("alt", `${mod.name} preview`);
      previewImg.addEventListener("error", () => {
        previewImg.style.display = "none";
        previewWrap.classList.add("mod-preview-empty");
      }, { once: true });

      previewWrap.appendChild(previewImg);
      this.container.appendChild(previewWrap);
    }

    // Başlık şeridi
    const header = document.createElement("div");
    header.className = "p-3 bg-slate-800 border-b border-slate-700 flex items-start justify-between gap-2 flex-shrink-0";

    const headerLeft = document.createElement("div");
    headerLeft.className = "flex items-start gap-2 min-w-0 flex-1";

    const title = document.createElement("h2");
    title.className = "text-base font-semibold text-slate-100 min-w-0 leading-tight";
    title.textContent = mod.name;
    headerLeft.appendChild(title);

    if (mod.isDlc) {
      const dlcBadge = document.createElement("span");
      dlcBadge.className = "dlc-badge";
      dlcBadge.textContent = "DLC";
      headerLeft.appendChild(dlcBadge);
    }

    const statusBadge = document.createElement("span");
    statusBadge.className = `shrink-0 text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded ${
      isActive
        ? "bg-rust text-white border border-rust"
        : "bg-slate-700 text-slate-300 border border-slate-600"
    }`;
    statusBadge.textContent = isActive ? i18n.t("badge_active") : i18n.t("badge_inactive");
    headerLeft.appendChild(statusBadge);

    const versionBadge = document.createElement("span");
    versionBadge.className = "max-w-[45%] text-xs px-2 py-1 bg-slate-900 text-rust-light rounded-md border border-slate-700 font-mono";
    versionBadge.textContent = mod.version?.trim() ?? "";

    header.appendChild(headerLeft);
    if (versionBadge.textContent) header.appendChild(versionBadge);
    this.container.appendChild(header);

    // Gövde
    const body = document.createElement("div");
    body.className = "detail-body p-3 space-y-3 flex-1 min-h-0";

    const error = gameErrors.of(mod);
    if (error) body.appendChild(this.createErrorSection(mod, error));

    // Yazar
    const authorSection = this.createSection("detail_author");
    authorSection.value.className = "text-slate-300 text-sm";
    authorSection.value.textContent = mod.author || i18n.t("detail_unknown");
    if (!mod.scenario) body.appendChild(authorSection.section);

    // Açıklama
    const descriptionSection = this.createSection("detail_description");
    descriptionSection.value.className = "mod-desc text-slate-300 text-xs leading-relaxed";
    descriptionSection.value.textContent = "";
    if (mod.description && mod.description.trim()) {
      descriptionSection.value.appendChild(renderModDescription(mod.description));
    } else {
      descriptionSection.value.textContent = i18n.t("detail_no_description");
    }
    body.appendChild(descriptionSection.section);

    if (mod.scenario) this.addScenarioSections(body, mod.scenario);

    // Package ID
    const packageSection = this.createSection("detail_package_id");
    packageSection.value.className = "font-mono text-[11px] text-slate-400 break-all select-all";
    packageSection.value.textContent = mod.package_id;
    if (!mod.scenario) body.appendChild(packageSection.section);

    if (mod.workshop_id) body.appendChild(this.createWorkshopSection(mod, mod.workshop_id));
    const replacement = workshopStatus.replacement(mod);
    if (replacement) body.appendChild(this.createReplacementSection(replacement));

    // Desteklenen sürümler
    const supportedSection = this.createSection("detail_supported");
    supportedSection.value.className = "text-slate-300 text-sm";
    if (supportedVersions.length > 0) {
      supportedVersions.forEach(v => {
        const chip = document.createElement("span");
        chip.className = "inline-block bg-slate-800 text-slate-300 px-2 py-0.5 rounded text-xs mr-1 mb-1";
        chip.textContent = v;
        supportedSection.value.appendChild(chip);
      });
    } else {
      supportedSection.value.textContent = i18n.t("detail_no_info");
    }
    const game = modStore.getGameVersion();
    if (!mod.isDlc && needsNewerGame(supportedVersions, game)) {
      const note = document.createElement("p");
      note.className = "text-xs text-slate-400";
      note.textContent = i18n.t("launch_newer_hint").replace("{game}", game);
      supportedSection.value.appendChild(note);
    }
    if (!mod.scenario) body.appendChild(supportedSection.section);

    // Bağımlılıklar
    const dependenciesSection = this.createSection("detail_dependencies");
    dependenciesSection.section.classList.remove("border-b", "border-slate-800");
    dependenciesSection.value.className = "text-slate-300 text-xs space-y-0.5";
    if (dependencies.length > 0) {
      dependencies.forEach(depId => {
        const depMod = modStore.findMod(depId);
        if (depMod) {
          const link = document.createElement("a");
          link.className = "text-rust-light hover:underline block truncate";
          link.href = "#";
          link.dataset.modId = depId;
          link.textContent = depMod.name;
          link.addEventListener("click", (e) => {
            e.preventDefault();
            const targetMod = modStore.findMod(depId);
            if (targetMod) this.showMod(targetMod);
          });
          dependenciesSection.value.appendChild(link);
        } else {
          const missing = document.createElement("span");
          missing.className = "text-slate-500 block truncate";
          missing.textContent = `${depId} (${i18n.t("detail_missing")})`;
          dependenciesSection.value.appendChild(missing);
        }
      });
    } else {
      dependenciesSection.value.textContent = i18n.t("detail_no_deps");
    }
    body.appendChild(dependenciesSection.section);

    // Ters bağımlılıklar — bu modu kullanan mod sayısı
    const dependents = modStore.getActiveDependents(mod.package_id);
    const dependentsSection = this.createSection("detail_dependents");
    dependentsSection.value.className = "text-slate-300 text-xs flex items-center justify-between gap-2";
    const dependentsCount = document.createElement("span");
    dependentsCount.className = "min-w-0 truncate";
    dependentsCount.textContent = dependents.length > 0
      ? i18n.t("detail_dependents_count").replace("{n}", String(dependents.length))
      : i18n.t("detail_dependents_none");
    dependentsSection.value.appendChild(dependentsCount);
    if (dependents.length > 0) {
      const showButton = document.createElement("button");
      showButton.type = "button";
      showButton.className = "shrink-0 px-2 py-1 text-[9px] font-mono uppercase tracking-wider rounded-sm border border-slate-600 text-slate-300 hover:bg-rust hover:text-slate-50 hover:border-rust transition-colors";
      showButton.textContent = i18n.t("detail_dependents_show");
      showButton.addEventListener("click", () => this.showDependentsDialog(mod, dependents));
      dependentsSection.value.appendChild(showButton);
    }
    body.appendChild(dependentsSection.section);

    this.container.appendChild(body);

    // Alt butonlar
    const footer = document.createElement("div");
    footer.className = "p-3 border-t border-slate-700 flex flex-wrap gap-2 flex-shrink-0";

    const toggleButton = document.createElement("button");
    toggleButton.className = "flex-[1_1_130px] whitespace-nowrap px-3 py-2 text-xs text-white rounded-md font-semibold transition-colors duration-200 bg-rust hover:bg-rust-light detail-btn-toggle-status";
    toggleButton.textContent = isActive ? i18n.t("mod_deactivate") : i18n.t("mod_activate");
    toggleButton.addEventListener("click", () => {
      modStore.toggleMod(mod.package_id);
    });
    footer.appendChild(toggleButton);

    if (workshopStatus.isOutdated(mod)) {
      const working = workshopStatus.isWorking(mod);
      const update = document.createElement("button");
      update.className = "detail-btn-update px-3 py-2 text-xs rounded-md border font-semibold inline-flex items-center gap-1.5";
      update.innerHTML = UPDATE_ICON;
      update.append(i18n.t(working ? "validate_downloading" : "menu_update_mod"));
      update.disabled = working;
      update.addEventListener("click", () => void workshopStatus.download(mod));
      footer.appendChild(update);
    }
    const workshopId = mod.workshop_id;
    if (workshopId) {
      footer.appendChild(this.linkButton("detail_workshop_open", workshopUrl(workshopId)));
    }
    if (mod.url && !(workshopId && mod.url.includes(workshopId))) {
      footer.appendChild(this.linkButton("detail_web", mod.url));
    }

    this.container.appendChild(footer);
  }

  private linkButton(labelKey: string, target: string): HTMLButtonElement {
    const button = document.createElement("button");
    button.className = "px-3 py-2 text-xs bg-slate-800 text-slate-200 rounded-md border border-slate-700 hover:bg-slate-700 transition-colors duration-200 font-semibold detail-btn-url inline-flex items-center gap-1.5";
    button.innerHTML = ICON_LINK;
    button.appendChild(document.createTextNode(i18n.t(labelKey)));
    button.addEventListener("click", () => {
      const url = target.trim();
      openUrl(/^https?:\/\//i.test(url) ? url : `https://${url}`).catch((err) => {
        Toast.show(`${i18n.t("detail_web_failed")}: ${err}`, "error");
      });
    });
    return button;
  }

  private createWorkshopSection(mod: ModMetadata, id: string): HTMLElement {
    const { section, value } = this.createSection("detail_workshop");
    value.className = "text-slate-300 text-xs leading-relaxed";
    const line = (text: string, className = "") => {
      const row = document.createElement("div");
      row.className = className;
      row.textContent = text;
      value.appendChild(row);
    };
    line(id, "font-mono text-[11px] text-slate-400 select-all");
    const record = workshopStatus.record(mod);
    if (!record) return section;
    if (!record.available) {
      line(i18n.t("workshop_removed"), "text-red-400");
      return section;
    }
    const lang = i18n.getCurrentLang();
    line(`${i18n.t("workshop_updated_at")}: ${formatDate(record.time_updated, lang)}`);
    line(`${i18n.t("workshop_installed_at")}: ${formatDate(workshopStatus.installedAt(mod), lang)}`);
    if (workshopStatus.isOutdated(mod)) line(i18n.t("workshop_outdated"), "text-rust-light font-semibold");
    return section;
  }

  /** "Yazarı bırakmış, devamı: X"; tıklayınca devamının Atölye sayfası açılır. */
  private createReplacementSection(next: Replacement): HTMLElement {
    const { section, value } = this.createSection("detail_replacement");
    const link = document.createElement("button");
    link.type = "button";
    link.className = "detail-replacement";
    link.textContent = i18n.t("replace_by").replace("{name}", next.name).replace("{author}", next.author);
    link.title = i18n.t("open_mod_page");
    link.addEventListener("click", () => void openModPage("", next.id));
    value.append(link);
    return section;
  }

  private createErrorSection(mod: ModMetadata, error: ModError): HTMLElement {
    const { section, value } = this.createSection("detail_errors");
    value.className = "detail-errors";
    value.dataset.level = error.level;
    for (const kind of error.kinds) {
      const line = document.createElement("p");
      const name = document.createElement("strong");
      name.textContent = `${i18n.t(`issue_${kind}`)}. `;
      line.append(name, i18n.t(`issue_${kind}_help`));
      value.append(line);
    }
    const show = document.createElement("button");
    show.type = "button";
    show.className = "lib-act";
    show.textContent = i18n.t("detail_errors_open");
    show.addEventListener("click", () => void windowManager.open("settings", `reports:${mod.package_id}`));
    value.append(show);
    return section;
  }

  /** Senaryonun yapıldığı sürüm bilgidir; eksik içerik ise oyunda o parçanın gelmeyeceğini söyler. */
  private addScenarioSections(body: HTMLElement, scenario: NonNullable<ModMetadata["scenario"]>): void {
    if (scenario.missing.length > 0) {
      const { section, value } = this.createSection("scenario_missing_title");
      value.className = "text-slate-300 text-xs leading-relaxed";
      const names = document.createElement("p");
      names.className = "font-mono text-[11px] text-rust-light break-words select-all";
      names.textContent = scenario.missing.join(", ");
      const help = document.createElement("p");
      help.className = "mt-1 text-slate-400";
      help.textContent = i18n.t("scenario_missing_help");
      value.append(names, help);
      body.append(section);
    }
    if (scenario.gameVersion) {
      const { section, value } = this.createSection("scenario_version");
      value.className = "text-slate-300 text-sm";
      value.textContent = scenario.gameVersion.split(".").slice(0, 2).join(".");
      body.append(section);
    }
  }

  /** Bu moda bağımlı modları listeler; satıra tıklayınca o modun detayı açılır. */
  private showDependentsDialog(mod: ModMetadata, dependents: ModMetadata[]): void {
    const overlay = document.createElement("div");
    overlay.className = "industrial-popup-overlay";
    overlay.innerHTML = `
      <div class="industrial-popup w-[520px] max-w-[calc(100vw-48px)]" role="dialog" aria-modal="true">
        <h3 id="dependents-title"></h3>
        <p id="dependents-desc" class="text-xs text-slate-400 leading-relaxed mb-3"></p>
        <div id="dependents-list" class="space-y-1 max-h-[55vh] overflow-y-auto"></div>
        <div class="industrial-popup-actions">
          <button type="button" class="btn-confirm" id="dependents-close"></button>
        </div>
      </div>`;
    document.body.appendChild(overlay);

    const titleEl = overlay.querySelector("#dependents-title") as HTMLElement;
    const descEl = overlay.querySelector("#dependents-desc") as HTMLElement;
    const listEl = overlay.querySelector("#dependents-list") as HTMLElement;
    const closeBtn = overlay.querySelector("#dependents-close") as HTMLButtonElement;
    titleEl.textContent = i18n.t("detail_dependents_title");
    descEl.textContent = i18n.t("detail_dependents_desc")
      .replace("{name}", mod.name)
      .replace("{n}", String(dependents.length));
    closeBtn.textContent = i18n.t("validate_close");

    const activeSet = new Set(modStore.getActiveProfileMods().map(normalizeModId));
    for (const dependent of dependents) {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "w-full text-left flex items-center justify-between gap-3 px-2 py-1.5 rounded-sm border border-slate-800 hover:border-rust hover:bg-slate-800/60 transition-colors";
      const info = document.createElement("span");
      info.className = "min-w-0";
      const name = document.createElement("span");
      name.className = "block text-xs text-slate-200 truncate";
      name.textContent = dependent.name || dependent.package_id;
      const id = document.createElement("span");
      id.className = "block text-[10px] text-slate-500 font-mono truncate";
      id.textContent = dependent.package_id;
      info.append(name, id);
      const badge = document.createElement("span");
      const isActive = activeSet.has(normalizeModId(dependent.package_id));
      badge.className = `shrink-0 text-[9px] font-mono uppercase tracking-wider px-1 py-px rounded-sm border ${isActive ? "text-rust-light border-rust/50" : "text-slate-400 border-slate-700"}`;
      badge.textContent = isActive ? i18n.t("badge_active") : i18n.t("badge_inactive");
      row.append(info, badge);
      row.addEventListener("click", () => {
        done();
        this.showMod(dependent);
      });
      listEl.appendChild(row);
    }

    const done = () => {
      document.removeEventListener("keydown", onKey);
      overlay.remove();
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") done(); };
    document.addEventListener("keydown", onKey);
    closeBtn.addEventListener("click", done);
    overlay.addEventListener("click", (e) => { if (e.target === overlay) done(); });
    closeBtn.focus();
  }

  private createSection(labelKey: string): { section: HTMLDivElement; value: HTMLDivElement } {
    const section = document.createElement("div");
    section.className = "border-b border-slate-800 pb-2";

    const label = document.createElement("span");
    label.className = "block text-[10px] uppercase text-slate-500 font-bold mb-0.5";
    label.setAttribute("data-i18n", labelKey);
    label.textContent = i18n.t(labelKey);

    const value = document.createElement("div");

    section.appendChild(label);
    section.appendChild(value);
    return { section, value };
  }

  private renderError(err: unknown): void {
    this.container.replaceChildren();

    const wrap = document.createElement("div");
    wrap.className = "flex flex-col items-center justify-center h-full text-center p-6 text-slate-500";

    const title = document.createElement("p");
    title.className = "text-sm text-red-400";
    title.textContent = i18n.t("detail_load_failed");
    wrap.appendChild(title);

    const detail = document.createElement("p");
    detail.className = "text-xs mt-2 break-words";
    detail.textContent = err instanceof Error ? err.message : String(err);
    wrap.appendChild(detail);

    this.container.appendChild(wrap);
  }

  /** Şu anda seçili olan modu döndürür (dışarıdan toggle için) */
  public getCurrentMod(): ModMetadata | null {
    return this.currentMod;
  }

  public clear(): void {
    this.currentMod = null;
    this.container.replaceChildren();

    const wrap = document.createElement("div");
    wrap.className = "flex flex-col items-center justify-center h-full text-center p-6 text-slate-500";

    const icon = document.createElement("span");
    icon.className = "inline-flex";
    icon.innerHTML = ICON_EMPTY;
    wrap.appendChild(icon);

    const text = document.createElement("p");
    text.className = "text-sm";
    text.textContent = i18n.t("detail_select_hint");
    wrap.appendChild(text);

    this.container.appendChild(wrap);
  }
}
