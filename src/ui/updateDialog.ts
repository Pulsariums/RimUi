import { getVersion } from "@tauri-apps/api/app";
import { emit, listen } from "@tauri-apps/api/event";
import { i18n } from "../services/i18nService";
import { findUpdate, installUpdate } from "../services/updater";

/** Pencere hangi sürümdeyken kapatıldıysa o yazılır; uygulama güncellenince kendiliğinden geçersiz olur. */
const MUTED_AT = "rimui_update_muted_at";

/** Açılışta yeni sürüm varsa sorar. Ağ yoksa sessiz kalır; elle denetim Ayarlar'dadır. */
export async function offerUpdate(): Promise<void> {
  const current = await getVersion();
  if (localStorage.getItem(MUTED_AT) === current) return;
  const update = await findUpdate().catch(() => null);
  if (!update) return;

  const overlay = document.createElement("div");
  overlay.className = "industrial-popup-overlay";
  overlay.innerHTML = `
    <div class="industrial-popup w-[480px] max-w-[calc(100vw-48px)]" role="dialog" aria-modal="true">
      <h3></h3>
      <ul class="update-notes"></ul>
      <p class="update-status" hidden></p>
      <label class="export-option update-mute"><input type="checkbox" /><span></span></label>
      <div class="industrial-popup-actions">
        <button type="button" class="btn-cancel"></button>
        <button type="button" class="btn-confirm"></button>
      </div>
    </div>`;
  const $ = <T extends HTMLElement>(s: string) => overlay.querySelector(s) as T;
  const mute = $<HTMLInputElement>("input");
  const later = $<HTMLButtonElement>(".btn-cancel");
  const install = $<HTMLButtonElement>(".btn-confirm");
  const status = $(".update-status");
  $("h3").textContent = i18n.t("update_available").replace("{v}", update.version);
  $(".update-mute span").textContent = i18n.t("update_mute");
  later.textContent = i18n.t("update_later");
  install.textContent = i18n.t("update_install");
  for (const note of update.notes) {
    const item = document.createElement("li");
    item.textContent = note;
    $("ul").append(item);
  }

  let busy = false;
  const close = () => {
    if (busy) return;
    if (mute.checked) localStorage.setItem(MUTED_AT, current);
    document.removeEventListener("keydown", onKey);
    overlay.remove();
  };
  const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") close(); };
  document.addEventListener("keydown", onKey);
  later.addEventListener("click", close);
  install.addEventListener("click", async () => {
    const say = (text: string) => {
      status.hidden = false;
      status.textContent = text;
    };
    busy = later.disabled = install.disabled = true;
    say(i18n.t("update_installing"));
    const stop = await listen<number>("self-update-progress", (e) => say(`${i18n.t("update_installing")} %${e.payload}`));
    try {
      const result = await installUpdate(update.version);
      busy = false;
      if (result === "page") return close();
      say(i18n.t("update_restarting"));
      // Kaydedilmemiş liste varsa yeniden başlatmadan önce ana pencere sorar.
      overlay.remove();
      document.removeEventListener("keydown", onKey);
      await emit("restart-request");
    } catch (err) {
      busy = later.disabled = install.disabled = false;
      install.textContent = i18n.t("btn_retry");
      say(`${i18n.t("update_failed")}: ${err}`);
    } finally {
      stop();
    }
  });
  document.body.append(overlay);
  install.focus();
}
