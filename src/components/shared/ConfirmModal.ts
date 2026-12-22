import { i18n } from "../../services/i18nService";

/**
 * Onay penceresi. Tauri'de `window.confirm` Promise döndürdüğü için `if (confirm(...))`
 * her zaman doğrudur; işlemler bu pencerenin sonucunu beklemek zorunda.
 */
export function confirmAction(title: string, okLabel: string, lines: string[] = [], cancelLabel = i18n.t("popup_cancel")): Promise<boolean> {
  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    overlay.className = "industrial-popup-overlay";
    overlay.innerHTML = `
      <div class="industrial-popup w-[430px] max-w-[calc(100vw-48px)]" role="alertdialog" aria-modal="true">
        <h3></h3>
        <div class="confirm-lines"></div>
        <div class="industrial-popup-actions">
          <button type="button" class="btn-cancel"></button>
          <button type="button" class="btn-confirm"></button>
        </div>
      </div>`;
    const cancel = overlay.querySelector(".btn-cancel") as HTMLButtonElement;
    const ok = overlay.querySelector(".btn-confirm") as HTMLButtonElement;
    overlay.querySelector("h3")!.textContent = title;
    for (const line of lines) {
      const p = document.createElement("p");
      p.textContent = line;
      overlay.querySelector(".confirm-lines")!.append(p);
    }
    cancel.textContent = cancelLabel;
    ok.textContent = okLabel;

    const done = (value: boolean) => {
      document.removeEventListener("keydown", onKey);
      overlay.remove();
      resolve(value);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") done(false);
    };
    document.addEventListener("keydown", onKey);
    cancel.addEventListener("click", () => done(false));
    ok.addEventListener("click", () => done(true));
    overlay.addEventListener("click", (e) => { if (e.target === overlay) done(false); });
    document.body.appendChild(overlay);
    cancel.focus();
  });
}

export const confirmDelete = (message: string): Promise<boolean> => confirmAction(message, i18n.t("mod_delete"));
