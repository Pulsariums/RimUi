import "../../styles.css";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { open, save } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import { enhanceSelects } from "../../ui/select";
import { emit, listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { ModService } from "../../services/modService";
import { settingsStore } from "../../store/settingsStore";
import { THEMES } from "../../ui/appearance";
import { renderReports } from "./reports";
import { getVersion } from "@tauri-apps/api/app";
import { findUpdate, installUpdate } from "../../services/updater";
import { Toast } from "../../components/shared/Toast";
import { i18n } from "../../services/i18nService";

const IS_WINDOWS = navigator.userAgent.includes("Windows");

/** Atölye penceresiyle paylaşılan yöntem anahtarı (aynı origin, aynı localStorage). */
const DOWNLOAD_METHOD_KEY = "scmd_download_method";

/** Atölye penceresiyle paylaşılan eşzamanlı indirme anahtarı. */
const CONCURRENT_DOWNLOADS_KEY = "scmd_concurrent_downloads";

/** Sekme kimliği → başlık anahtarı eşlemesi (aria-label için). */
interface HistoryInfo {
  name: string;
  steps: number;
  redo: number;
}

const TAB_I18N_KEYS: Record<string, string> = {
  general: "settings_tab_general",
  paths: "settings_tab_paths",
  download: "settings_tab_download",
  reports: "settings_tab_reports",
  advanced: "settings_tab_advanced",
  about: "settings_tab_about"
};

/** Eşzamanlı indirme sayısı: yoksa/geçersizse 1 (sıralı), aralık 1-100. */
function readConcurrentSetting(): number {
  const raw = (localStorage.getItem(CONCURRENT_DOWNLOADS_KEY) || "").trim();
  if (!raw) return 1;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.max(1, Math.min(100, Math.trunc(n))) : 1;
}

/** Kaydedilmemiş taslak: tek kaydetme modelinin bellekteki hali. */
interface DraftSettings {
  rimworld_mods_path: string;
  rimworld_config_path: string;
  rimworld_exe_path: string;
  db_path: string;
  steamcmd_path: string;
  historyLimit: number;
  language: string;
  font: string;
}

type LeaveResult = "save" | "discard" | "cancel";

interface DialogButton {
  label: string;
  value: string;
  variant?: "primary" | "danger" | "ghost";
  isDefault?: boolean;
}

type ProbeResult<T> = { ok: true; data: T } | { ok: false; error: string };

class SettingsApp {
  private history: HistoryInfo | null = null;
  private activeTab = "";
  /** Hatalar sekmesi bu modun son oyundaki kartıyla açılır. */
  private focusedMod = "";
  private draft: DraftSettings;
  private base: DraftSettings;
  private fieldErrors: Record<string, string> = {};
  private checkedPaths: Record<string, string> = {};
  private fieldWarnings: Record<string, string> = {};
  private tabSwitching = false;
  private saving = false;

  private dialogResolve: ((value: string) => void) | null = null;
  private dialogKeyHandler: ((e: KeyboardEvent) => void) | null = null;

  private scanInProgress = false;
  private scanTimer: number | null = null;
  private statusTimer: number | null = null;

  constructor() {
    this.base = this.snapshotFromStore();
    this.draft = { ...this.base };

    document.title = i18n.t("settings_window_title");
    i18n.applyI18n();
    this.applyTabLabels();

    this.setupTitleBar();
    this.setupTabs();
    this.setupDirtyBar();
    this.setupDialogBackdrop();
    this.showTab("general");
    this.renderDirtyBar();
    this.setupFocusRequests();
    this.setupScanProgress();
    // Açılışta backend'e mevcut eşzamanlı indirme sayısını bildir.
    void ModService.setDownloadConcurrency(readConcurrentSetting());

    // Dil değişince yalnız etiketleri tazele; taslaktaki alan değerleri korunur.
    document.addEventListener("lang-changed", () => {
      document.title = i18n.t("settings_window_title");
      this.draft.language = i18n.getCurrentLang();
      this.base.language = i18n.getCurrentLang();
      i18n.applyI18n();
      this.applyTabLabels();
      if (this.activeTab) this.renderContent(this.activeTab);
    });
    // Başka pencereden dil değişirse (ana pencere gibi) bu pencere de güncellensin
    window.addEventListener("storage", (e) => {
      if (e.key === "app_lang") i18n.setLanguage(e.newValue || "tr");
    });
    void listen<HistoryInfo>("history-info", (e) => {
      this.history = e.payload;
      this.renderHistoryInfo();
    });
  }

  // ============================================================
  // TASLAK / KİRLİLİK
  // ============================================================

  private snapshotFromStore(): DraftSettings {
    const s = settingsStore.getSettings();
    return {
      rimworld_mods_path: s.rimworld_mods_path || "",
      rimworld_config_path: s.rimworld_config_path || "",
      rimworld_exe_path: s.rimworld_exe_path || "",
      db_path: s.db_path || "",
      steamcmd_path: s.steamcmd_path || "",
      historyLimit: s.historyLimit ?? 30,
      language: i18n.getCurrentLang(),
      font: s.font || "inter"
    };
  }

  private resetDraft() {
    this.base = this.snapshotFromStore();
    this.base.language = i18n.getCurrentLang();
    this.draft = { ...this.base };
    this.fieldErrors = {};
    this.fieldWarnings = {};
    this.renderDirtyBar();
    if (this.activeTab) this.renderContent(this.activeTab);
  }

  /** Aktif sekmedeki input değerlerini taslağa işler. */
  private syncDraftFromInputs() {
    const read = (id: string, apply: (v: string) => void) => {
      const el = document.getElementById(id) as HTMLInputElement | HTMLSelectElement | null;
      if (el) apply(el.value);
    };
    read("path-mods", (v) => (this.draft.rimworld_mods_path = v));
    read("path-config", (v) => (this.draft.rimworld_config_path = v));
    read("path-exe", (v) => (this.draft.rimworld_exe_path = v));
    read("path-db", (v) => (this.draft.db_path = v));
    read("path-steamcmd", (v) => (this.draft.steamcmd_path = v));
    read("select-language", (v) => (this.draft.language = v));
    read("select-font", (v) => (this.draft.font = v));
    read("select-history-limit", (v) => {
      const n = parseInt(v, 10);
      if (!Number.isNaN(n)) this.draft.historyLimit = n;
    });
  }

  private isDirty(): boolean {
    const a = this.draft;
    const b = this.base;
    return (
      a.rimworld_mods_path !== b.rimworld_mods_path ||
      a.rimworld_config_path !== b.rimworld_config_path ||
      a.rimworld_exe_path !== b.rimworld_exe_path ||
      a.db_path !== b.db_path ||
      a.steamcmd_path !== b.steamcmd_path ||
      a.historyLimit !== b.historyLimit ||
      a.language !== b.language ||
      a.font !== b.font
    );
  }

  private renderDirtyBar() {
    const bar = document.getElementById("settings-dirty-bar");
    if (!bar) return;
    const dirty = this.isDirty();
    bar.classList.toggle("hidden", !dirty);
    bar.classList.toggle("flex", dirty);
    // Hata, denetlenen değere aittir; değer değişince söner.
    const paths = this.draft as unknown as Record<string, string>;
    const stale = Object.keys(this.fieldErrors).filter((key) => paths[key] !== this.checkedPaths[key]);
    if (stale.length === 0) return;
    stale.forEach((key) => delete this.fieldErrors[key]);
    this.renderFieldErrors();
  }

  // ============================================================
  // PENCERE / SEKMELER
  // ============================================================

  private setupTitleBar() {
    const appWindow = getCurrentWebviewWindow();
    document.getElementById("btn-window-min")?.addEventListener("click", () => appWindow.minimize());
    document.getElementById("btn-window-max")?.addEventListener("click", () => appWindow.toggleMaximize());
    document.getElementById("btn-window-close")?.addEventListener("click", async () => {
      if (!this.isDirty()) {
        await appWindow.close();
        return;
      }
      this.syncDraftFromInputs();
      const result = await this.showLeaveDialog(i18n.t("settings_leave_message_close"));
      if (result === "save") {
        if (await this.saveDraft()) await appWindow.close();
      } else if (result === "discard") {
        this.resetDraft();
        await appWindow.close();
      }
    });
  }

  private setupTabs() {
    document.querySelectorAll(".settings-tab").forEach((btn) => {
      btn.addEventListener("click", () => {
        const tab = (btn as HTMLElement).dataset.tab;
        if (tab) void this.requestTab(tab);
      });
    });
  }

  /** Sekme düğmelerinin aria etiketlerini aktif dile göre yazar. */
  private applyTabLabels() {
    document.querySelectorAll<HTMLElement>(".settings-tab").forEach((btn) => {
      const key = TAB_I18N_KEYS[btn.dataset.tab || ""];
      if (key) btn.setAttribute("aria-label", i18n.t(key));
    });
  }

  /** Tek kaydetme modelinin alt çubuğu: KAYDET / GERİ AL. */
  private setupDirtyBar() {
    document.getElementById("btn-draft-save")?.addEventListener("click", () => void this.saveDraft());
    document.getElementById("btn-draft-discard")?.addEventListener("click", () => {
      this.resetDraft();
      Toast.show(i18n.t("settings_discarded"), "info");
    });
  }

  /** Kirli formdan ayrılmada [Kaydet] [Kaydetme] [Kal] sorar (varsayılan Kal). */
  private async requestTab(tab: string) {
    if (tab === this.activeTab || this.tabSwitching) return;
    this.tabSwitching = true;
    try {
      if (this.isDirty()) {
        this.syncDraftFromInputs();
        const result = await this.showLeaveDialog();
        if (result === "cancel") return;
        if (result === "save") {
          const saved = await this.saveDraft();
          if (!saved) return;
        }
        if (result === "discard") {
          this.resetDraft();
          Toast.show(i18n.t("settings_discarded"), "info");
        }
      }
      this.showTab(tab);
    } finally {
      this.tabSwitching = false;
    }
  }

  private showTab(tab: string) {
    this.activeTab = tab;
    document.querySelectorAll(".settings-tab").forEach((b) => b.classList.remove("active", "text-slate-100", "bg-slate-800"));
    const activeBtn = document.querySelector(`.settings-tab[data-tab="${tab}"]`) as HTMLElement | null;
    if (activeBtn) activeBtn.classList.add("active", "text-slate-100", "bg-slate-800");
    this.applyTabLabels();
    this.renderContent(tab);
  }

  // ============================================================
  // İÇERİK
  // ============================================================

  private renderContent(tab: string) {
    const content = document.getElementById("settings-content");
    if (!content) return;
    this.fieldErrors = {};
    this.fieldWarnings = {};

    switch (tab) {
      case "general":
        content.innerHTML = `
          <h2 class="text-sm font-mono font-bold uppercase tracking-widest text-slate-400 border-b border-slate-800 pb-3 mb-6">${i18n.t("settings_general_title")}</h2>
          <div class="space-y-6">
            <div>
              <label class="block text-xs font-mono text-slate-500 mb-2">${i18n.t("settings_language_label")}</label>
              <select id="select-language" class="w-full max-w-xs bg-slate-900 border border-slate-700/40 px-3 py-2 text-xs font-mono text-slate-300 rounded focus:outline-none focus:border-slate-500">
                <option value="tr">Türkçe</option>
                <option value="en">English</option>
                <option value="de">Deutsch</option>
                <option value="fr">Français</option>
                <option value="es">Español</option>
                <option value="ru">Русский</option>
              </select>
              <p class="text-[10px] text-slate-500 mt-2">${i18n.t("settings_language_hint")}</p>
            </div>
            <div>
              <span id="theme-label" class="block text-xs font-mono text-slate-500 mb-2">${i18n.t("settings_theme_label")}</span>
              <div class="theme-picker" role="radiogroup" aria-labelledby="theme-label">
                ${THEMES.map(t => `<button type="button" role="radio" data-theme="${t}" class="theme-swatch">
                  <span class="theme-swatch-art"><i></i><i></i><i></i><i></i></span>
                  <span class="theme-swatch-name">${i18n.t(`theme_${t}`)}</span>
                </button>`).join("")}
              </div>
            </div>
            <div>
              <label class="block text-xs font-mono text-slate-500 mb-2">${i18n.t("settings_font_label")}</label>
              <select id="select-font" class="w-full max-w-xs bg-slate-900 border border-slate-700/40 px-3 py-2 text-xs font-mono text-slate-300 rounded focus:outline-none focus:border-slate-500">
                <option value="inter">${i18n.t("settings_font_inter")}</option>
                <option value="system">${i18n.t("settings_font_system")}</option>
                <option value="mono">${i18n.t("settings_font_mono")}</option>
                <option value="candara">${i18n.t("settings_font_candara")}</option>
                <option value="marker">${i18n.t("settings_font_marker")}</option>
                <option value="comic">${i18n.t("settings_font_comic")}</option>
              </select>
              <p class="text-[10px] text-slate-500 mt-2">${i18n.t("settings_font_hint")}</p>
            </div>
          </div>
        `;
        {
          const langSelect = document.getElementById("select-language") as HTMLSelectElement | null;
          if (langSelect) {
            langSelect.value = this.draft.language;
            langSelect.addEventListener("change", () => {
              const lang = langSelect.value;
              this.draft.language = lang;
              this.base.language = lang;
              i18n.setLanguage(lang);
              // Diğer pencereler (ana pencere + Atölye) anında çevrilsin
              void emit("language-changed", { lang }).catch(() => {});
              this.renderDirtyBar();
              Toast.show(i18n.t("settings_language_changed"), "success");
            });
          }
        }
        {
          const swatches = content.querySelectorAll<HTMLButtonElement>(".theme-swatch");
          const mark = () => swatches.forEach(b =>
            b.setAttribute("aria-checked", String(b.dataset.theme === document.documentElement.dataset.theme)));
          mark();
          swatches.forEach(b => b.addEventListener("click", () => {
            settingsStore.setSettings({ ...settingsStore.getSettings(), theme: b.dataset.theme });
            mark();
          }));
        }
        {
          const fontSelect = document.getElementById("select-font") as HTMLSelectElement | null;
          if (fontSelect) {
            fontSelect.value = this.draft.font || "inter";
            fontSelect.addEventListener("change", () => {
              const font = fontSelect.value;
              this.draft.font = font;
              this.base.font = font;
              settingsStore.setSettings({ ...settingsStore.getSettings(), font });
              this.renderDirtyBar();
              Toast.show(i18n.t("settings_font_changed"), "success");
            });
          }
        }
        break;

      case "paths":
        content.innerHTML = `
          <h2 class="text-sm font-mono font-bold uppercase tracking-widest text-slate-400 border-b border-slate-800 pb-3 mb-6">${i18n.t("settings_paths_title")}</h2>
          <div class="space-y-5">
            <div data-field="rimworld_mods_path">
              <label class="block text-xs font-mono text-slate-500 mb-2">${i18n.t("settings_mods_label")}</label>
              <div class="flex space-x-2">
                <input type="text" id="path-mods" class="flex-1 bg-slate-900 border border-slate-700/40 px-3 py-2 text-xs font-mono text-slate-300 rounded focus:outline-none focus:border-slate-500" placeholder="${i18n.t("settings_mods_ph")}" />
                <button id="btn-browse-mods" class="px-3 py-2 bg-slate-800 border border-slate-700/50 text-[10px] font-mono hover:bg-slate-700 rounded transition-colors text-slate-400 hover:text-slate-100">${i18n.t("settings_browse")}</button>
              </div>
              <p class="field-msg hidden text-[10px] font-mono mt-1 leading-relaxed"></p>
            </div>
            <div data-field="rimworld_config_path">
              <label class="block text-xs font-mono text-slate-500 mb-2">${i18n.t("settings_config_label")}</label>
              <div class="flex space-x-2">
                <input type="text" id="path-config" class="flex-1 bg-slate-900 border border-slate-700/40 px-3 py-2 text-xs font-mono text-slate-300 rounded focus:outline-none focus:border-slate-500" placeholder="${i18n.t("settings_config_ph")}" />
                <button id="btn-browse-config" class="px-3 py-2 bg-slate-800 border border-slate-700/50 text-[10px] font-mono hover:bg-slate-700 rounded transition-colors text-slate-400 hover:text-slate-100">${i18n.t("settings_browse")}</button>
              </div>
              <p class="field-msg hidden text-[10px] font-mono mt-1 leading-relaxed"></p>
            </div>
            <div data-field="rimworld_exe_path">
              <label class="block text-xs font-mono text-slate-500 mb-2">${i18n.t("settings_exe_label")}</label>
              <div class="flex space-x-2">
                <input type="text" id="path-exe" class="flex-1 bg-slate-900 border border-slate-700/40 px-3 py-2 text-xs font-mono text-slate-300 rounded focus:outline-none focus:border-slate-500" placeholder="${i18n.t("settings_exe_ph")}" />
                <button id="btn-browse-exe" class="px-3 py-2 bg-slate-800 border border-slate-700/50 text-[10px] font-mono hover:bg-slate-700 rounded transition-colors text-slate-400 hover:text-slate-100">${i18n.t("settings_browse")}</button>
              </div>
              <p class="field-msg hidden text-[10px] font-mono mt-1 leading-relaxed"></p>
            </div>
            <div data-field="db_path">
              <label class="block text-xs font-mono text-slate-500 mb-2">${i18n.t("settings_db_label")}</label>
              <div class="flex space-x-2">
                <input type="text" id="path-db" class="flex-1 bg-slate-900 border border-slate-700/40 px-3 py-2 text-xs font-mono text-slate-300 rounded focus:outline-none focus:border-slate-500" placeholder="${i18n.t("settings_db_ph")}" />
                <button id="btn-browse-db" class="px-3 py-2 bg-slate-800 border border-slate-700/50 text-[10px] font-mono hover:bg-slate-700 rounded transition-colors text-slate-400 hover:text-slate-100">${i18n.t("settings_browse")}</button>
              </div>
              <p class="field-msg hidden text-[10px] font-mono mt-1 leading-relaxed"></p>
            </div>
            <div data-field="steamcmd_path">
              <label class="block text-xs font-mono text-slate-500 mb-2">${i18n.t("settings_steamcmd_label")}</label>
              <div class="flex space-x-2">
                <input type="text" id="path-steamcmd" class="flex-1 bg-slate-900 border border-slate-700/40 px-3 py-2 text-xs font-mono text-slate-300 rounded focus:outline-none focus:border-slate-500" placeholder="${i18n.t("settings_steamcmd_ph")}" />
                <button id="btn-auto-steamcmd" class="px-3 py-2 bg-rust/80 border border-rust/60 text-[10px] font-mono font-bold hover:bg-rust rounded transition-colors text-white whitespace-nowrap">${i18n.t("settings_auto_install")}</button>
                <button id="btn-browse-steamcmd" class="px-3 py-2 bg-slate-800 border border-slate-700/50 text-[10px] font-mono hover:bg-slate-700 rounded transition-colors text-slate-400 hover:text-slate-100">${i18n.t("settings_browse")}</button>
              </div>
              <p class="field-msg hidden text-[10px] font-mono mt-1 leading-relaxed"></p>
            </div>
            <div class="flex space-x-2">
              <button id="btn-detect-paths" class="px-4 py-2 bg-slate-800 border border-slate-700/50 text-[10px] font-mono hover:bg-slate-700 rounded transition-colors text-slate-400 hover:text-slate-100">${i18n.t("settings_auto_detect")}</button>
              <button id="btn-save-paths" class="px-4 py-2 bg-rust/80 border border-rust/50 text-[10px] font-mono font-bold hover:bg-rust rounded transition-colors text-white">${i18n.t("settings_save")}</button>
            </div>
          </div>
        `;
        this.bindPathControls();
        break;

      case "download":
        content.innerHTML = `
          <h2 class="text-sm font-mono font-bold uppercase tracking-widest text-slate-400 border-b border-slate-800 pb-3 mb-6">${i18n.t("settings_download_title")}</h2>
          <div class="space-y-5">
            <div>
              <label class="block text-xs font-mono text-slate-500 mb-2">${i18n.t("settings_download_method_label")}</label>
              <select id="select-download-method" class="w-full max-w-xs bg-slate-900 border border-slate-700/40 px-3 py-2 text-xs font-mono text-slate-300 rounded focus:outline-none focus:border-slate-500">
                <option value="">${i18n.t("settings_method_ask")}</option>
                <option value="steamcmd">${i18n.t("settings_method_steamcmd")}</option>
                <option value="steam">${i18n.t("settings_method_steam")}</option>
              </select>
              <p class="text-[10px] text-slate-500 mt-2 leading-relaxed">${i18n.t("settings_method_hint")}</p>
            </div>
            <div class="mt-5">
              <label class="block text-xs font-mono text-slate-500 mb-2">${i18n.t("settings_concurrent_label")}</label>
              <input id="concurrent-downloads" type="number" min="1" max="100" step="1" class="w-28 bg-slate-900 border border-slate-700/40 px-3 py-2 text-xs font-mono text-slate-300 rounded focus:outline-none focus:border-slate-500" />
              <p class="text-[10px] font-mono text-slate-500 mt-1">${i18n.t("settings_concurrent_hint")}</p>
            </div>
          </div>
        `;
        {
          const methodSelect = document.getElementById("select-download-method") as HTMLSelectElement | null;
          if (methodSelect) {
            methodSelect.value = localStorage.getItem(DOWNLOAD_METHOD_KEY) || "";
            methodSelect.addEventListener("change", () => {
              const value = methodSelect.value;
              if (value) localStorage.setItem(DOWNLOAD_METHOD_KEY, value);
              else localStorage.removeItem(DOWNLOAD_METHOD_KEY);
              Toast.show(i18n.t("settings_method_saved"), "success");
            });
          }
          const concurrentInput = document.getElementById("concurrent-downloads") as HTMLInputElement | null;
          if (concurrentInput) {
            concurrentInput.value = String(readConcurrentSetting());
            const applyConcurrency = () => {
              const parsed = Number(concurrentInput.value);
              const n =
                concurrentInput.value.trim() !== "" && Number.isFinite(parsed)
                  ? Math.max(1, Math.min(100, Math.trunc(parsed)))
                  : 3;
              concurrentInput.value = String(n);
              localStorage.setItem(CONCURRENT_DOWNLOADS_KEY, String(n));
              void ModService.setDownloadConcurrency(n);
            };
            concurrentInput.addEventListener("input", applyConcurrency);
            concurrentInput.addEventListener("change", applyConcurrency);
          }
        }
        break;

      case "advanced":
        content.innerHTML = `
          <h2 class="text-sm font-mono font-bold uppercase tracking-widest text-slate-400 border-b border-slate-800 pb-3 mb-6">${i18n.t("settings_advanced_title")}</h2>
          <div class="space-y-5">
            <div>
              <label class="block text-xs font-mono text-slate-500 mb-2">${i18n.t("settings_clear_cache_label")}</label>
              <p class="text-[10px] text-slate-500 mb-3">${i18n.t("settings_clear_cache_hint")}</p>
              <button id="btn-clear-cache" class="px-4 py-2 bg-slate-800 border border-slate-700/50 text-[10px] font-mono hover:bg-slate-700 rounded transition-colors text-slate-400 hover:text-slate-100">${i18n.t("settings_clear_cache_btn")}</button>
            </div>
            <div>
              <label class="block text-xs font-mono text-slate-500 mb-2">${i18n.t("settings_history_limit_label")}</label>
              <p class="text-[10px] text-slate-500 mb-3">${i18n.t("settings_history_limit_hint")}</p>
              <select id="select-history-limit" class="w-full max-w-xs bg-slate-900 border border-slate-700/40 px-3 py-2 text-xs font-mono text-slate-300 rounded focus:outline-none focus:border-rust">
                <option value="10">${i18n.t("settings_history_step_option").replace("{n}", "10")}</option>
                <option value="20">${i18n.t("settings_history_step_option").replace("{n}", "20")}</option>
                <option value="30">${i18n.t("settings_history_step_option").replace("{n}", "30")}</option>
                <option value="50">${i18n.t("settings_history_step_option").replace("{n}", "50")}</option>
              </select>
            </div>
            <div>
              <label class="block text-xs font-mono text-slate-500 mb-2">${i18n.t("settings_clear_history_label")}</label>
              <p id="history-info" class="text-[10px] text-slate-500 mb-3"></p>
              <button id="btn-clear-history" class="px-4 py-2 bg-red-900/30 border border-red-800/50 text-[10px] font-mono hover:bg-red-900/60 rounded transition-colors text-red-400 hover:text-red-300">${i18n.t("settings_clear_history_btn")}</button>
            </div>
          </div>
        `;
        {
          const limitSelect = document.getElementById("select-history-limit") as HTMLSelectElement | null;
          if (limitSelect) {
            limitSelect.value = String(this.draft.historyLimit ?? 30);
            limitSelect.addEventListener("change", () => {
              this.draft.historyLimit = parseInt(limitSelect.value, 10) || 30;
              this.renderDirtyBar();
              this.renderHistoryInfo();
            });
          }
          document.getElementById("btn-clear-history")?.addEventListener("click", () => void this.handleClearHistory());
          document.getElementById("btn-clear-cache")?.addEventListener("click", () => void this.handleClearCache());
          this.history = null;
          this.renderHistoryInfo();
        }
        break;

      case "reports":
        void renderReports(content, this.focusedMod);
        this.focusedMod = "";
        break;

      case "about":
        content.innerHTML = `
          <h2 class="text-sm font-mono font-bold uppercase tracking-widest text-slate-400 border-b border-slate-800 pb-3 mb-6">${i18n.t("settings_about_title")}</h2>
          <p class="text-[10px] text-slate-500 mb-4 leading-relaxed">${i18n.t("settings_about_desc")}</p>
          <div class="space-y-3 text-xs font-mono text-slate-500">
            <p><span class="text-slate-400">${i18n.t("settings_about_app")}:</span> RimUI</p>
            <p><span class="text-slate-400">${i18n.t("settings_about_version")}:</span> <span id="app-version"></span></p>
            <p><span class="text-slate-400">${i18n.t("settings_about_infra")}:</span> Tauri v2 + Vite 6 + Tailwind v4</p>
            <p><span class="text-slate-400">${i18n.t("settings_about_dev")}:</span> Pulsar</p>
            <p><span class="text-slate-400">GitHub:</span> <a id="btn-open-github" href="https://github.com/Pulsariums/RimUi" target="_blank" rel="noopener noreferrer" class="text-rust-light hover:underline">Pulsariums/RimUi</a></p>
          </div>
          <div class="flex items-center gap-3 mt-4">
            <button id="btn-check-update" class="px-4 py-2 bg-slate-800 border border-slate-700/50 text-[10px] font-mono hover:bg-slate-700 rounded transition-colors text-slate-400 hover:text-slate-100">${i18n.t("update_check")}</button>
            <span id="update-status" class="text-[10px] font-mono text-slate-400" role="status"></span>
          </div>
        `;
        content.querySelector("#btn-open-github")?.addEventListener("click", (e) => {
          e.preventDefault();
          void openUrl("https://github.com/Pulsariums/RimUi");
        });
        this.bindUpdater();
        break;
    }
    enhanceSelects(content);
  }

  // ============================================================
  // YOLLAR
  // ============================================================

  /** GÖZAT diyalogu için mantıklı başlangıç yolu: önce dolu alan, sonra Rust tespiti. */
  private async browseDefaultPath(kind: "mods" | "config" | "exe" | "steamcmd"): Promise<string | undefined> {
    const current =
      kind === "mods" ? this.draft.rimworld_mods_path :
      kind === "config" ? this.draft.rimworld_config_path :
      kind === "exe" ? this.draft.rimworld_exe_path :
      this.draft.steamcmd_path;
    if (current && current.trim()) return current.trim();
    try {
      const detected = await ModService.detectRimworldPaths();
      if (kind === "mods") return detected.mods_path || undefined;
      if (kind === "config") return detected.config_path || undefined;
      if (kind === "exe") return detected.executable_path || detected.exe_path || undefined;
      return detected.steamcmd_path || undefined;
    } catch {
      return undefined;
    }
  }

  private bindUpdater() {
    void getVersion().then((v) => {
      const el = document.getElementById("app-version");
      if (el) el.textContent = `v${v}`;
    });
    const btn = document.getElementById("btn-check-update") as HTMLButtonElement | null;
    const status = document.getElementById("update-status");
    if (!btn || !status) return;
    let pending: Awaited<ReturnType<typeof findUpdate>> = null;
    btn.addEventListener("click", async () => {
      btn.disabled = true;
      try {
        if (pending) {
          status.textContent = i18n.t("update_installing");
          const unlisten = await listen<number>("self-update-progress", (e) => {
            status.textContent = `${i18n.t("update_installing")} %${e.payload}`;
          });
          const result = await installUpdate(pending.version).finally(unlisten);
          if (result === "page") {
            status.textContent = i18n.t("update_page_opened");
            return;
          }
          status.textContent = i18n.t("update_restarting");
          // Kaydedilmemiş mod listesi ana penceredir; yeniden başlatmaya o karar verir.
          await emit("restart-request");
          return;
        }
        status.textContent = i18n.t("update_checking");
        pending = await findUpdate();
        status.textContent = pending
          ? i18n.t("update_available").replace("{v}", pending.version)
          : i18n.t("update_latest");
        if (pending) btn.textContent = i18n.t("update_install");
      } catch (e) {
        status.textContent = `${i18n.t("update_failed")}: ${e}`;
      } finally {
        btn.disabled = false;
      }
    });
  }

  private bindPathControls() {
    const modsInput = document.getElementById("path-mods") as HTMLInputElement | null;
    const configInput = document.getElementById("path-config") as HTMLInputElement | null;
    const exeInput = document.getElementById("path-exe") as HTMLInputElement | null;
    const dbInput = document.getElementById("path-db") as HTMLInputElement | null;
    const steamcmdInput = document.getElementById("path-steamcmd") as HTMLInputElement | null;

    const bind = (
      el: HTMLInputElement | null,
      get: () => string,
      set: (v: string) => void
    ) => {
      if (!el) return;
      el.value = get();
      const handler = () => {
        set(el.value);
        this.renderDirtyBar();
      };
      el.addEventListener("input", handler);
      el.addEventListener("change", handler);
    };

    bind(modsInput, () => this.draft.rimworld_mods_path, (v) => (this.draft.rimworld_mods_path = v));
    bind(configInput, () => this.draft.rimworld_config_path, (v) => (this.draft.rimworld_config_path = v));
    bind(exeInput, () => this.draft.rimworld_exe_path, (v) => (this.draft.rimworld_exe_path = v));
    bind(dbInput, () => this.draft.db_path, (v) => (this.draft.db_path = v));
    bind(steamcmdInput, () => this.draft.steamcmd_path, (v) => (this.draft.steamcmd_path = v));

    document.getElementById("btn-browse-mods")?.addEventListener("click", async () => {
      const defaultPath = await this.browseDefaultPath("mods");
      const selected = await open({
        directory: true,
        multiple: false,
        title: i18n.t("settings_browse_mods_title"),
        ...(defaultPath ? { defaultPath } : {})
      });
      if (selected && typeof selected === "string" && modsInput) {
        modsInput.value = selected;
        this.draft.rimworld_mods_path = selected;
        this.renderDirtyBar();
      }
    });

    document.getElementById("btn-browse-config")?.addEventListener("click", async () => {
      const defaultPath = await this.browseDefaultPath("config");
      const selected = await open({
        directory: false,
        multiple: false,
        title: i18n.t("settings_browse_config_title"),
        filters: [{ name: "XML", extensions: ["xml"] }],
        ...(defaultPath ? { defaultPath } : {})
      });
      if (selected && typeof selected === "string" && configInput) {
        configInput.value = selected;
        this.draft.rimworld_config_path = selected;
        this.renderDirtyBar();
      }
    });

    document.getElementById("btn-browse-exe")?.addEventListener("click", async () => {
      const defaultPath = await this.browseDefaultPath("exe");
      const selected = await open({
        directory: false,
        multiple: false,
        title: i18n.t("settings_browse_exe_title"),
        filters: IS_WINDOWS ? [{ name: "EXE", extensions: ["exe"] }] : undefined,
        ...(defaultPath ? { defaultPath } : {})
      });
      if (selected && typeof selected === "string" && exeInput) {
        exeInput.value = selected;
        this.draft.rimworld_exe_path = selected;
        this.renderDirtyBar();
      }
    });

    document.getElementById("btn-browse-db")?.addEventListener("click", async () => {
      const selected = await save({
        title: i18n.t("settings_browse_db_title"),
        defaultPath: dbInput?.value || "mods_cache.db",
        filters: [{ name: "SQLite", extensions: ["db"] }]
      });
      if (selected && typeof selected === "string" && dbInput) {
        dbInput.value = selected;
        this.draft.db_path = selected;
        this.renderDirtyBar();
      }
    });

    document.getElementById("btn-browse-steamcmd")?.addEventListener("click", async () => {
      const defaultPath = await this.browseDefaultPath("steamcmd");
      const selected = await open({
        directory: false,
        multiple: false,
        title: i18n.t("settings_browse_steamcmd_title"),
        filters: IS_WINDOWS ? [{ name: "EXE", extensions: ["exe"] }] : undefined,
        ...(defaultPath ? { defaultPath } : {})
      });
      if (selected && typeof selected === "string" && steamcmdInput) {
        steamcmdInput.value = selected;
        this.draft.steamcmd_path = selected;
        this.renderDirtyBar();
      }
    });

    // SteamCMD'yi tek tıkla indir/kur; başarılı kurulumda yol anında kalıcı yazılır.
    const autoBtn = document.getElementById("btn-auto-steamcmd") as HTMLButtonElement | null;
    void listen<{ progress: number; speed: string; message: string; mod_id?: string }>("steamcmd-progress", (ev) => {
      if (autoBtn && ev.payload.message) {
        autoBtn.textContent = `%${Math.round(ev.payload.progress)}`;
        autoBtn.title = ev.payload.message;
      }
    }).catch(() => {});
    autoBtn?.addEventListener("click", async () => {
      if (!autoBtn || autoBtn.disabled) return;
      autoBtn.disabled = true;
      autoBtn.textContent = i18n.t("settings_steamcmd_installing");
      try {
        const path = await ModService.steamcmdSetup();
        const current = settingsStore.getSettings();
        settingsStore.setSettings({ ...current, steamcmd_path: path });
        this.base.steamcmd_path = path;
        this.draft.steamcmd_path = path;
        if (steamcmdInput) steamcmdInput.value = path;
        this.renderDirtyBar();
        Toast.show(i18n.t("settings_steamcmd_installed"), "success");
      } catch (e) {
        autoBtn.title = String(e);
        Toast.show(i18n.t("settings_steamcmd_failed").replace("{error}", String(e)), "error");
      } finally {
        autoBtn.disabled = false;
        autoBtn.textContent = i18n.t("settings_auto_install");
        autoBtn.title = "";
      }
    });

    document.getElementById("btn-detect-paths")?.addEventListener("click", async () => {
      try {
        const detected = await ModService.detectRimworldPaths();
        if (detected.mods_path) {
          this.draft.rimworld_mods_path = detected.mods_path;
          if (modsInput) modsInput.value = detected.mods_path;
        }
        if (detected.config_path) {
          this.draft.rimworld_config_path = detected.config_path;
          if (configInput) configInput.value = detected.config_path;
        }
        if (detected.executable_path) {
          this.draft.rimworld_exe_path = detected.executable_path;
          if (exeInput) exeInput.value = detected.executable_path;
        }
        if (!this.draft.steamcmd_path.trim() && detected.steamcmd_path) {
          this.draft.steamcmd_path = detected.steamcmd_path;
          if (steamcmdInput) steamcmdInput.value = detected.steamcmd_path;
        }
        this.renderDirtyBar();
        const found = [detected.mods_path, detected.config_path, detected.executable_path].filter(Boolean).length;
        Toast.show(i18n.t("settings_detect_success").replace("{found}", String(found)), found > 0 ? "success" : "warning");
      } catch (e) {
        console.error("Otomatik tespit hatası:", e);
        Toast.show(i18n.t("settings_detect_failed"), "error");
      }
    });

    document.getElementById("btn-save-paths")?.addEventListener("click", () => void this.saveDraft());
  }

  /** Rust komutunu doğrudan çağırır; doğrulama hataları toast'a düşmesin. */
  private async probe<T>(command: string, args: Record<string, unknown>): Promise<ProbeResult<T>> {
    try {
      return { ok: true, data: await invoke<T>(command, args) };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  private async validateExePath(path: string): Promise<string> {
    if ((await this.probe("check_game_exe", { path })).ok) return "";
    return i18n.t(/[\\/]RimWorld(Win64|Win|Linux64|Linux)?(\.exe)?$/i.test(path) ? "settings_err_exe_folder" : "settings_err_exe_name");
  }

  /** Her yol için gerçek doğrulama (IS-53). Hatalı alan kaydı engeller. */
  private async validateDraft(): Promise<Record<string, string>> {
    const errors: Record<string, string> = {};
    const d = this.draft;

    // Boş yol kaydı kilitlemez: ilk kurulumda yollar boşken diğer ayarlar
    // kaydedilebilir. Yalnız önceden dolu olan yol boşaltılamaz.
    const mods = d.rimworld_mods_path.trim();
    const baseMods = this.base.rimworld_mods_path.trim();
    if (!mods && baseMods) {
      errors.rimworld_mods_path = i18n.t("settings_err_mods_required");
    } else if (mods && mods !== baseMods) {
      // Değişmeyen yolu her kayıtta yeniden taramak (pahalı) yerine yalnız
      // değişen yolu Rust tarafında doğrula.
      const res = await this.probe<unknown[]>("scan_mods_from_path", { path: mods });
      if (!res.ok) {
        errors.rimworld_mods_path = i18n.t("settings_err_mods_scan").replace("{error}", res.error);
      } else if (!Array.isArray(res.data) || res.data.length === 0) {
        this.fieldWarnings.rimworld_mods_path = i18n.t("settings_warn_empty_mods");
      }
    }

    const config = d.rimworld_config_path.trim();
    const baseConfig = this.base.rimworld_config_path.trim();
    if (!config && baseConfig) {
      errors.rimworld_config_path = i18n.t("settings_err_config_required");
    } else if (config) {
      if (!/[\\/]modsconfig\.xml$/i.test(config)) {
        errors.rimworld_config_path = i18n.t("settings_err_config_name");
      } else if (config !== baseConfig) {
        const res = await this.probe("read_mods_config", { path: config });
        if (!res.ok) errors.rimworld_config_path = i18n.t("settings_err_config_read").replace("{error}", res.error);
      }
    }

    const exe = d.rimworld_exe_path.trim();
    if (exe) {
      const problem = await this.validateExePath(exe);
      if (problem) errors.rimworld_exe_path = problem;
    }

    const db = d.db_path.trim();
    if (db && !/\.db$/i.test(db)) {
      errors.db_path = i18n.t("settings_err_db_ext");
    }

    const steamcmd = d.steamcmd_path.trim();
    if (steamcmd) {
      if (IS_WINDOWS && !/\.exe$/i.test(steamcmd)) {
        errors.steamcmd_path = i18n.t("settings_err_steamcmd_ext");
      } else if (steamcmd !== this.base.steamcmd_path.trim()) {
        const res = await ModService.steamcmdResolve(steamcmd).catch(() => null);
        if (res && res.status !== "ok") {
          errors.steamcmd_path =
            res.status === "found_elsewhere" && res.path
              ? i18n.t("settings_err_steamcmd_elsewhere").replace("{path}", res.path)
              : i18n.t("settings_err_steamcmd_missing");
        }
      }
    }

    return errors;
  }

  private renderFieldErrors() {
    document.querySelectorAll<HTMLElement>("[data-field]").forEach((wrap) => {
      const key = wrap.dataset.field || "";
      const input = wrap.querySelector<HTMLInputElement>("input");
      const msg = wrap.querySelector<HTMLElement>(".field-msg");
      const error = this.fieldErrors[key];
      const warning = this.fieldWarnings[key];

      if (input) {
        input.classList.toggle("border-red-500", !!error);
        input.classList.toggle("border-slate-700/40", !error);
        input.setAttribute("aria-invalid", error ? "true" : "false");
      }
      if (msg) {
        const text = error || warning || "";
        msg.textContent = text;
        msg.classList.toggle("hidden", !text);
        msg.classList.toggle("text-red-400", !!error);
        msg.classList.toggle("text-rust-light", !error && !!warning);
      }
    });
  }

  // ============================================================
  // KAYDETME (tek model)
  // ============================================================

  private async saveDraft(): Promise<boolean> {
    if (this.saving) return false;
    this.saving = true;
    this.syncDraftFromInputs();
    this.fieldErrors = {};
    this.fieldWarnings = {};
    this.setStatus(i18n.t("settings_status_verifying"));
    try {
      return await this.saveDraftValidated();
    } finally {
      this.saving = false;
    }
  }

  private async saveDraftValidated(): Promise<boolean> {
    this.checkedPaths = { ...(this.draft as unknown as Record<string, string>) };
    const errors = await this.validateDraft();
    const warnings = { ...this.fieldWarnings };
    this.fieldErrors = errors;
    if (Object.keys(errors).length > 0) {
      // Sekme değişimi alan durumlarını sıfırlar; hataları yeniden ata.
      if (this.activeTab !== "paths") this.showTab("paths");
      this.fieldErrors = errors;
      this.fieldWarnings = warnings;
      this.renderFieldErrors();
      const firstInvalid = document.querySelector<HTMLInputElement>("[aria-invalid='true']");
      firstInvalid?.focus();
      Toast.show(i18n.t("settings_warn_fields"), "error");
      this.setStatus("");
      return false;
    }

    const d = this.draft;
    try {
      settingsStore.setSettings({
        ...settingsStore.getSettings(),
        rimworld_mods_path: d.rimworld_mods_path.trim(),
        rimworld_config_path: d.rimworld_config_path.trim(),
        rimworld_exe_path: d.rimworld_exe_path.trim(),
        db_path: d.db_path.trim(),
        steamcmd_path: d.steamcmd_path.trim(),
        historyLimit: d.historyLimit,
        font: d.font
      });
    } catch (e) {
      Toast.show(i18n.t("settings_err_save").replace("{error}", String(e)), "error");
      return false;
    }

    this.base = this.snapshotFromStore();
    this.base.language = d.language;
    this.draft = { ...this.base };
    this.renderFieldErrors();
    this.renderDirtyBar();

    Toast.show(i18n.t("settings_status_saved"), "success");
    void this.emitRescan("settings_status_saved_rescan");
    return true;
  }

  /** Ana pencereye rescan sinyali (IS-53). */
  private async emitRescan(statusKey: string) {
    this.setStatus(i18n.t(statusKey));
    // Ana pencere taramayı kendi içinde çalıştırır; bu bayrak kısa süre temizliği kilitler.
    this.scanInProgress = true;
    if (this.scanTimer !== null) clearTimeout(this.scanTimer);
    this.scanTimer = window.setTimeout(() => {
      this.scanInProgress = false;
      this.scanTimer = null;
    }, 12000);
    try {
      await emit("rescan", { source: "settings", at: Date.now() });
      // Ana penceredeki mevcut dinleyici bu olayla kütüphaneyi sessizce tazeler.
      await emit("mods-library-changed", { source: "settings", at: Date.now() });
    } catch (e) {
      console.warn("rescan olayı gönderilemedi:", e);
    }
  }

  private setupScanProgress() {
    listen<{ current: number; total: number }>("mods-scan-progress", (event) => {
      this.scanInProgress = true;
      const { current, total } = event.payload;
      if (total > 0 && current >= total) {
        this.setStatus(i18n.t("settings_status_scan_done").replace("{n}", String(total)));
      } else if (total > 0) {
        this.setStatus(
          i18n.t("settings_status_scanning")
            .replace("{current}", String(current))
            .replace("{total}", String(total))
        );
      }
      if (this.scanTimer !== null) clearTimeout(this.scanTimer);
      this.scanTimer = window.setTimeout(() => {
        this.scanInProgress = false;
        this.scanTimer = null;
      }, 2500);
    }).catch(() => {});
  }

  private setStatus(text: string) {
    const el = document.getElementById("settings-status");
    if (!el) return;
    el.textContent = text;
    el.classList.remove("hidden");
    if (this.statusTimer !== null) clearTimeout(this.statusTimer);
    this.statusTimer = window.setTimeout(() => {
      el.classList.add("hidden");
      this.statusTimer = null;
    }, 6000);
  }

  // ============================================================
  // BAŞLAT HATASI → EXE ALANI (IS-52)
  // ============================================================

  private setupFocusRequests() {
    listen<{ field?: string }>("settings-focus", (event) => {
      const field = event.payload?.field;
      if (!field || field === "rimworld_exe_path") void this.focusExeField();
    }).catch(() => {});
    const openReport = (tab: string) => {
      if (!tab.startsWith("reports:")) return false;
      this.focusedMod = tab.slice("reports:".length);
      this.showTab("reports");
      return true;
    };
    void listen<{ label: string; tab: string }>("open-tab", ({ payload }) => {
      if (payload.label === "settings") openReport(payload.tab);
    }).catch(() => {});
    if (openReport(decodeURIComponent(location.hash.slice(1)))) return;
    const hash = location.hash.toLowerCase();
    if (hash.includes("exe") || hash.includes("paths")) void this.focusExeField();
  }

  private async focusExeField() {
    if (this.activeTab !== "paths") this.showTab("paths");
    const input = document.getElementById("path-exe") as HTMLInputElement | null;
    if (!input) return;
    input.focus();
    input.select();
    input.classList.add("ring-1", "ring-rust");
    window.setTimeout(() => input.classList.remove("ring-1", "ring-rust"), 1800);
    this.setStatus(i18n.t("settings_status_choose_exe"));
  }

  // ============================================================
  // YIKICI İŞLEMLER (IS-55)
  // ============================================================

  /** Geçmişi ana pencere yönetir; bilgi ondan istenir, temizleme ona bildirilir. */
  private renderHistoryInfo() {
    const info = document.getElementById("history-info");
    if (!info) return;
    if (!this.history) {
      info.textContent = "";
      void emit("history-info-request");
      return;
    }
    info.textContent = i18n
      .t("settings_history_info")
      .replace("{name}", this.history.name)
      .replace("{steps}", String(this.history.steps))
      .replace("{limit}", String(this.draft.historyLimit))
      .replace("{redo}", String(this.history.redo));
  }

  private async handleClearHistory() {
    const h = this.history;
    if (!h) {
      Toast.show(i18n.t("settings_no_active_profile"), "error");
      return;
    }
    const result = await this.openDialog({
      title: i18n.t("settings_history_clear_title"),
      message: i18n.t("settings_history_clear_message").replace("{name}", h.name),
      detail: i18n
        .t("settings_history_clear_detail")
        .replace("{steps}", String(h.steps))
        .replace("{redo}", String(h.redo)),
      buttons: [
        { label: i18n.t("settings_cancel"), value: "cancel", variant: "ghost", isDefault: true },
        { label: i18n.t("settings_history_clear_confirm"), value: "confirm", variant: "danger" }
      ]
    });
    if (result !== "confirm") return;
    await emit("history-clear");
    Toast.show(i18n.t("settings_history_cleared").replace("{name}", h.name), "success");
  }

  private async handleClearCache() {
    if (this.scanInProgress) {
      Toast.show(i18n.t("settings_status_scan_locked"), "warning");
      return;
    }
    const settings = settingsStore.getSettings();
    if (!settings.db_path) {
      Toast.show(i18n.t("settings_db_not_set"), "error");
      return;
    }

    const result = await this.openDialog({
      title: i18n.t("settings_cache_clear_title"),
      message: i18n.t("settings_cache_clear_message"),
      detail: i18n.t("settings_cache_clear_detail"),
      buttons: [
        { label: i18n.t("settings_cancel"), value: "cancel", variant: "ghost", isDefault: true },
        { label: i18n.t("settings_clear_cache_btn"), value: "confirm", variant: "danger" }
      ]
    });
    if (result !== "confirm") return;

    try {
      await ModService.clearModsCache(settings.db_path);
      Toast.show(i18n.t("settings_cache_cleared_toast"), "success");
    } catch (e) {
      Toast.show(i18n.t("settings_cache_clear_failed").replace("{error}", String(e)), "error");
      return;
    }

    const again = await this.openDialog({
      title: i18n.t("settings_cache_cleared_title"),
      message: i18n.t("settings_cache_cleared_message"),
      detail: i18n.t("settings_cache_cleared_detail"),
      buttons: [
        { label: i18n.t("settings_close"), value: "cancel", variant: "ghost", isDefault: true },
        { label: i18n.t("settings_scan_now"), value: "confirm", variant: "primary" }
      ]
    });
    if (again === "confirm") void this.emitRescan("settings_status_cache_cleared_rescan");
  }

  // ============================================================
  // DİYALOG
  // ============================================================

  private setupDialogBackdrop() {
    document.querySelectorAll<HTMLElement>("[data-dialog-cancel]").forEach((el) =>
      el.addEventListener("click", () => this.closeDialog("cancel"))
    );
  }

  private openDialog(opts: {
    title: string;
    message: string;
    detail?: string;
    buttons: DialogButton[];
  }): Promise<string> {
    const modal = document.getElementById("settings-dialog");
    const card = document.getElementById("settings-dialog-card");
    const titleEl = document.getElementById("settings-dialog-title");
    const messageEl = document.getElementById("settings-dialog-message");
    const detailEl = document.getElementById("settings-dialog-detail");
    const actions = document.getElementById("settings-dialog-actions");
    if (!modal || !card || !titleEl || !messageEl || !detailEl || !actions) return Promise.resolve("cancel");

    titleEl.textContent = opts.title;
    messageEl.textContent = opts.message;
    if (opts.detail) {
      detailEl.textContent = opts.detail;
      detailEl.classList.remove("hidden");
    } else {
      detailEl.textContent = "";
      detailEl.classList.add("hidden");
    }

    actions.innerHTML = "";
    let defaultBtn: HTMLButtonElement | null = null;
    for (const spec of opts.buttons) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = spec.label;
      btn.className = `px-4 py-2 text-[10px] font-mono font-bold rounded border transition-colors ${
        spec.variant === "danger"
          ? "bg-red-900/30 border-red-800/50 text-red-400 hover:bg-red-900/60 hover:text-red-300"
          : spec.variant === "primary"
            ? "bg-rust/80 border-rust/50 text-slate-100 hover:bg-rust"
            : "bg-slate-800 border-slate-700/50 text-slate-400 hover:bg-slate-700 hover:text-slate-100"
      }`;
      btn.addEventListener("click", () => this.closeDialog(spec.value));
      actions.appendChild(btn);
      if (spec.isDefault) defaultBtn = btn;
    }

    modal.classList.remove("hidden");
    this.dialogKeyHandler = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        this.closeDialog("cancel");
        return;
      }
      if (e.key === "Tab") this.trapFocus(e, card);
    };
    document.addEventListener("keydown", this.dialogKeyHandler);
    (defaultBtn ?? (actions.querySelector("button") as HTMLButtonElement | null))?.focus();

    return new Promise<string>((resolve) => {
      this.dialogResolve = resolve;
    });
  }

  private closeDialog(value: string) {
    document.getElementById("settings-dialog")?.classList.add("hidden");
    if (this.dialogKeyHandler) {
      document.removeEventListener("keydown", this.dialogKeyHandler);
      this.dialogKeyHandler = null;
    }
    const resolve = this.dialogResolve;
    this.dialogResolve = null;
    resolve?.(value);
  }

  private async showLeaveDialog(message?: string): Promise<LeaveResult> {
    const result = await this.openDialog({
      title: i18n.t("settings_leave_title"),
      message: message || i18n.t("settings_leave_message"),
      detail: i18n.t("settings_leave_detail"),
      buttons: [
        { label: i18n.t("settings_leave_save"), value: "save", variant: "primary" },
        { label: i18n.t("settings_leave_discard"), value: "discard", variant: "danger" },
        { label: i18n.t("settings_leave_cancel"), value: "cancel", variant: "ghost", isDefault: true }
      ]
    });
    return (result === "save" || result === "discard" ? result : "cancel") as LeaveResult;
  }

  /** Modal içinde Tab/Shift+Tab döngüsü (odak tuzağı). */
  private trapFocus(e: KeyboardEvent, container: HTMLElement | null) {
    if (!container) return;
    const focusables = [...container.querySelectorAll<HTMLElement>(
      'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
    )].filter((el) => el.offsetParent !== null);
    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const active = document.activeElement as HTMLElement | null;
    if (e.shiftKey) {
      if (active === first || !active || !container.contains(active)) {
        e.preventDefault();
        last.focus();
      }
    } else if (active === last || !active || !container.contains(active)) {
      e.preventDefault();
      first.focus();
    }
  }
}

document.addEventListener("DOMContentLoaded", () => {
  new SettingsApp();
});
