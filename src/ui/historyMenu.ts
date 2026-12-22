import { i18n } from "../services/i18nService";
import type { HistoryEntry, ModProfile } from "../types";

/** Bir adımın kısa anlatımı: eklenen, çıkarılan ve yeri değişen modlar. */
function describe(entry: HistoryEntry, nameOf: (id: string) => string): string {
  const removed = entry.removed.map(([, id]) => id);
  const added = entry.added.map(([, id]) => id);
  const parts = ([
    ["history_added", added.filter(id => !removed.includes(id))],
    ["history_removed", removed.filter(id => !added.includes(id))],
    ["history_moved", added.filter(id => removed.includes(id))]
  ] as [string, string[]][]).filter(([, ids]) => ids.length > 0).map(([key, ids]) =>
    `${i18n.t(key)}: ${ids.length <= 2 ? ids.map(nameOf).join(", ") : i18n.t("history_mods").replace("{n}", String(ids.length))}`);
  return parts.join(" · ");
}

/**
 * Tarihçe listesi. En üstte geri alınmış adımlar, ortada şimdiki hâl, altta yapılanlar durur.
 * Seçilen satır `jump`a kaç adım gidileceğini verir: eksi geri, artı ileri.
 */
export function toggleHistoryMenu(button: HTMLElement, profile: ModProfile, nameOf: (id: string) => string, jump: (steps: number) => void): void {
  const existing = document.querySelector(".history-menu");
  if (existing) {
    existing.dispatchEvent(new Event("close"));
    return;
  }
  const menu = document.createElement("div");
  menu.className = "history-menu";
  menu.setAttribute("role", "menu");
  const listeners = new AbortController();
  const close = () => {
    listeners.abort();
    menu.remove();
    button.setAttribute("aria-expanded", "false");
  };

  const row = (text: string, time: number, steps: number, className = "") => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = `history-row ${className}`;
    b.setAttribute("role", "menuitem");
    const label = document.createElement("span");
    label.textContent = label.title = text;
    const when = document.createElement("time");
    when.textContent = time ? new Date(time).toLocaleString(i18n.getCurrentLang(), { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "";
    b.append(label, when);
    b.addEventListener("click", () => {
      close();
      if (steps !== 0) jump(steps);
    });
    return b;
  };

  const done = profile.history ?? [];
  const undone = profile.redo_history ?? [];
  const last = done.length - 1;
  // Bir satır "bu adım yapıldıktan sonraki liste" demektir; en alttaki, tarihçenin başındaki listedir.
  menu.append(
    ...undone.map((e, i) => row(describe(e, nameOf), e.timestamp, undone.length - i, "is-undone")),
    ...done.map((_, i) => done[last - i]).map((e, i) => row(describe(e, nameOf), e.timestamp, -i, i === 0 ? "is-current" : "")),
    row(i18n.t("history_start"), 0, -done.length, done.length === 0 ? "is-current" : "")
  );

  const { signal } = listeners;
  menu.addEventListener("close", close, { signal });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") close(); }, { signal });
  document.addEventListener("pointerdown", (e) => {
    const target = e.target as HTMLElement;
    if (!menu.contains(target) && !button.contains(target)) close();
  }, { signal });
  window.addEventListener("resize", close, { signal });

  document.body.append(menu);
  const r = button.getBoundingClientRect();
  menu.style.top = `${r.bottom + 6}px`;
  menu.style.maxHeight = `${window.innerHeight - r.bottom - 18}px`;
  menu.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - menu.offsetWidth - 8))}px`;
  button.setAttribute("aria-expanded", "true");
  menu.querySelector(".is-current")?.scrollIntoView({ block: "nearest" });
}
