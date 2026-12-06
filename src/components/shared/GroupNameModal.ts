import { i18n } from "../../services/i18nService";

/**
 * Tarayıcı `prompt()` yerine endüstriyel grup adı penceresi.
 * Boş/iptal durumunda `null` döner.
 */
export function promptGroupName(title: string, initial = ""): Promise<string | null> {
  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    overlay.className = "industrial-popup-overlay";
    overlay.innerHTML = `
      <div class="industrial-popup w-[430px] max-w-[calc(100vw-48px)]" role="dialog" aria-modal="true">
        <h3 id="group-name-title"></h3>
        <input id="group-name-input" type="text" class="w-full bg-slate-950 border border-slate-700 px-3 py-2 text-xs font-mono text-slate-200 rounded focus:outline-none focus:border-rust" autocomplete="off" />
        <div class="industrial-popup-actions">
          <button type="button" class="btn-cancel" id="group-name-cancel"></button>
          <button type="button" class="btn-confirm" id="group-name-ok"></button>
        </div>
      </div>`;
    document.body.appendChild(overlay);

    const titleEl = overlay.querySelector("#group-name-title") as HTMLElement;
    const input = overlay.querySelector("#group-name-input") as HTMLInputElement;
    const cancelBtn = overlay.querySelector("#group-name-cancel") as HTMLButtonElement;
    const okBtn = overlay.querySelector("#group-name-ok") as HTMLButtonElement;

    titleEl.textContent = title;
    input.value = initial;
    cancelBtn.textContent = i18n.t("popup_cancel");
    okBtn.textContent = i18n.t(initial ? "popup_save" : "popup_create");

    const done = (value: string | null) => {
      document.removeEventListener("keydown", onKey);
      overlay.remove();
      resolve(value);
    };
    const submit = () => {
      const value = input.value.trim();
      if (!value) {
        input.focus();
        return;
      }
      done(value);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") done(null);
      if (e.key === "Enter") submit();
    };

    document.addEventListener("keydown", onKey);
    cancelBtn.addEventListener("click", () => done(null));
    okBtn.addEventListener("click", submit);
    overlay.addEventListener("click", (e) => { if (e.target === overlay) done(null); });
    input.focus();
    input.select();
  });
}
