import { Toast } from "../components/shared/Toast";
import { gameErrors, type Watch } from "../services/gameErrors";
import { i18n } from "../services/i18nService";
import { suspects } from "../services/markStore";
import { modStore } from "../store";
import { profileStore } from "../store/profileStore";

const KEY = "rimui_suspect_trial";

/** Tek tıkla kapatılan şüpheliler; geri açılınca herkes eski yerine döner. */
interface Trial {
  profile: string;
  ids: string[];
  before: string[];
  watch: Watch | null;
  /** Sonraki oyunda izlenen hatalardan kaçı yine çıktı. */
  seen: number | null;
}

function load(): Trial | null {
  try {
    return JSON.parse(localStorage.getItem(KEY) || "null") as Trial | null;
  } catch {
    return null;
  }
}

function save(trial: Trial | null): void {
  if (trial) localStorage.setItem(KEY, JSON.stringify(trial));
  else localStorage.removeItem(KEY);
}

const profileKey = (): string => {
  const p = profileStore.getActiveProfile();
  return p ? p.id || p.name : "";
};

/** `ids`, `before` listesindeki komşularının ardına konur. */
export function putBack(current: string[], before: string[], ids: string[]): string[] {
  const wanted = new Set(ids);
  const list = [...current];
  before.forEach((id, i) => {
    if (!wanted.has(id) || list.includes(id)) return;
    const neighbour = before.slice(0, i).reverse().find(x => list.includes(x));
    list.splice(neighbour ? list.indexOf(neighbour) + 1 : 0, 0, id);
  });
  return list;
}

/** Aktif rafın üstündeki satır: kaç şüpheli var, hepsini kapat veya geri aç. İşaret yoksa görünmez. */
export function setupSuspectBar(): void {
  const bar = document.getElementById("suspect-bar");
  if (!bar) return;

  const render = () => {
    const active = new Set(modStore.getActiveProfileMods());
    let trial = load();
    if (trial?.profile !== profileKey()) trial = null;
    const off = trial?.ids.filter(id => !active.has(id) && modStore.findMod(id)) ?? [];
    // Kullanıcı hepsini kendisi açtıysa deneme bitmiştir.
    if (trial && off.length === 0) {
      save(null);
      trial = null;
    }
    const marked = suspects.all().filter(id => modStore.findMod(id));
    const on = marked.filter(id => active.has(id));
    bar.hidden = marked.length === 0 && off.length === 0;
    if (bar.hidden) return;

    const button = (label: string, run: () => void) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "lib-act";
      b.textContent = i18n.t(label);
      b.addEventListener("click", run);
      return b;
    };
    const text = document.createElement("span");
    text.textContent = off.length > 0
      ? i18n.t("suspect_off").replace("{n}", String(off.length))
      : i18n.t("suspect_count").replace("{n}", String(marked.length));
    bar.replaceChildren(text);
    if (off.length > 0 && trial) {
      const { before } = trial;
      bar.append(button("suspect_turn_on", () => {
        save(null);
        modStore.replaceActiveMods(putBack(modStore.getActiveProfileMods(), before, off), "batch_toggle");
      }));
    } else if (on.length > 0) {
      bar.append(button("suspect_turn_off", () => {
        save({ profile: profileKey(), ids: on, before: [...modStore.getActiveProfileMods()], watch: gameErrors.watch(on), seen: null });
        modStore.toggleMods(on);
      }));
    }
    if (marked.length > 0) bar.append(button("suspect_clear", () => suspects.set(marked, false)));
    if (off.length > 0 && trial?.watch && trial.seen !== null) {
      const result = document.createElement("small");
      result.textContent = verdict(trial.seen, trial.watch.errors.length);
      bar.append(result);
    }
  };

  const check = () => {
    const trial = load();
    const seen = trial?.watch ? gameErrors.stillSeen(trial.watch) : null;
    if (trial?.watch && seen !== null && seen !== trial.seen) {
      save({ ...trial, seen });
      Toast.show(verdict(seen, trial.watch.errors.length), seen === 0 ? "success" : "info");
    }
    render();
  };

  suspects.subscribe(render);
  modStore.subscribe(render);
  modStore.subscribeActiveMods(render);
  gameErrors.subscribe(check);
  document.addEventListener("lang-changed", render);
  render();
}

const verdict = (seen: number, total: number): string =>
  i18n.t(seen === 0 ? "suspect_gone" : seen === total ? "suspect_still" : "suspect_partly")
    .replace("{gone}", String(total - seen))
    .replace("{n}", String(total));

