import { createElement } from "../../utils/dom";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { Toast } from "./Toast";
import { i18n } from "../../services/i18nService";

/** Windows'ta RimWorld Mods klasörünün yaygın Steam konumları (sırayla). */
const STEAM_MODS_PATHS = [
  "C:\\Program Files (x86)\\Steam\\steamapps\\common\\RimWorld\\Mods",
  "C:\\Program Files\\Steam\\steamapps\\common\\RimWorld\\Mods",
];

export class FolderSetupModal {
  private element: HTMLElement;
  private onFolderSelected: (path: string) => void | Promise<void>;

  /** Escape ile kapanış — open() sırasında eklenir, close() sırasında kaldırılır. */
  private handleKeydown = (event: KeyboardEvent) => {
    if (event.key === "Escape") this.close();
  };

  constructor(onFolderSelected: (path: string) => void | Promise<void>) {
    this.onFolderSelected = onFolderSelected;
    this.element = createElement("div", "industrial-popup-overlay");

    this.element.innerHTML = `
      <div class="industrial-popup relative" role="dialog" aria-modal="true">
        <button type="button" id="btn-close-folder-modal" class="absolute top-2 right-2 p-1 leading-none text-lg text-slate-400 hover:text-rust-light focus:outline-none" aria-label="${i18n.t('toast_close_aria')}" title="${i18n.t('toast_close_aria')}">×</button>
        <h3 class="pr-8">${i18n.t('folder_modal_title')}</h3>
        <p>${i18n.t('folder_modal_desc')}</p>
        <p class="text-xs text-slate-400 leading-relaxed mb-2">${i18n.t('folder_modal_hint')}</p>
        <code class="block p-2.5 my-2.5 bg-slate-950 border border-slate-700 font-mono text-[10px] text-slate-300">C:\\Program Files (x86)\\Steam\\steamapps\\common\\RimWorld\\Mods</code>
        <div class="industrial-popup-actions">
          <button type="button" id="btn-skip-folder" class="btn-cancel">${i18n.t('setup_skip')}</button>
          <button type="button" id="btn-select-folder" class="btn-confirm">${i18n.t('folder_modal_select')}</button>
        </div>
      </div>
    `;

    this.element.querySelector("#btn-close-folder-modal")?.addEventListener("click", () => this.close());
    this.element.querySelector("#btn-skip-folder")?.addEventListener("click", () => this.close());
    this.element.querySelector("#btn-select-folder")?.addEventListener("click", () => this.selectFolder());
  }

  /**
   * Dialogun açılacağı yolu belirler: önce kayıtlı yol, sonra var olan Steam
   * konumu. Hiçbiri yoksa `undefined` döner ve `defaultPath` gönderilmez.
   */
  private async resolveDefaultPath(): Promise<string | undefined> {
    let stored: string | null = null;
    try {
      stored = localStorage.getItem("rimworld_mods_path");
    } catch {
      stored = null;
    }
    if (stored && stored.trim()) return stored.trim();

    try {
      const detected = await invoke<{ mods_path: string | null }>("detect_rimworld_paths");
      const modsPath = detected?.mods_path;
      if (modsPath && STEAM_MODS_PATHS.some((p) => p.toLowerCase() === modsPath.toLowerCase())) {
        return modsPath;
      }
    } catch {
      // Tespit komutu yoksa (ör. tarayıcı önizlemesi) defaultPath gönderilmez.
    }
    return undefined;
  }

  private async selectFolder() {
    try {
      const defaultPath = await this.resolveDefaultPath();
      const selected = await open({
        directory: true,
        multiple: false,
        title: i18n.t("setup_select_folder_title"),
        ...(defaultPath ? { defaultPath } : {}),
      });

      if (selected && typeof selected === "string") {
        try {
          await this.onFolderSelected(selected);
          this.close();
        } catch (e) {
          const detail = e instanceof Error ? e.message : String(e);
          Toast.show(i18n.t("folder_save_failed") + " " + detail, "error");
        }
      }
    } catch {
      Toast.show(i18n.t("toast_folder_dialog_failed"), "error");
    }
  }

  public open() {
    const root = document.getElementById("modal-container");
    (root ?? document.body).appendChild(this.element);
    document.addEventListener("keydown", this.handleKeydown);
  }

  public close() {
    document.removeEventListener("keydown", this.handleKeydown);
    this.element.remove();
  }
}
