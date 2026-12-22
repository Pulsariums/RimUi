import { i18n } from "../services/i18nService";
import { answerBisect, bisectResult, startBisect, stepsLeft, testList, type BisectState } from "../utils/bisect";

const KEY = "rimui_bisect";

interface Saved {
  state: BisectState;
  history: BisectState[];
  /** Aramadan önce oyunun dosyasında duran liste; bitince aynen geri yazılır. */
  before: string[];
  /** Oyunun dosyasında şu an deneme listesi mi var? */
  written: boolean;
}

export interface BisectHost {
  /** Oyuna yazılacak listenin tamamı, oyunun sırasıyla. */
  fullList(): Promise<string[]>;
  readGame(): Promise<string[]>;
  writeGame(mods: string[]): Promise<boolean>;
  canDisable(id: string): boolean;
  dependsOn(id: string): string[];
  nameOf(id: string): string;
  play(): Promise<void>;
  deactivate(id: string): void;
  onChange(): void;
}

function load(): Saved | null {
  try {
    return JSON.parse(localStorage.getItem(KEY) || "null") as Saved | null;
  } catch {
    return null;
  }
}

/** Deneme sürerken oyunun dosyasındaki yarım liste kullanıcının listesi sanılmamalı. */
export const isBisectListInGame = (): boolean => load()?.written === true;

/** Kullanıcı kendi listesini oyuna yazdı; dosyada artık deneme listesi yok. */
export function markGameListRestored(): void {
  const saved = load();
  if (saved?.written) localStorage.setItem(KEY, JSON.stringify({ ...saved, written: false }));
}

export async function openBisect(host: BisectHost): Promise<void> {
  if (document.getElementById("bisect-title")) return;
  const overlay = document.createElement("div");
  overlay.className = "industrial-popup-overlay";
  overlay.innerHTML = `
    <div class="industrial-popup w-[500px] max-w-[calc(100vw-48px)]" role="dialog" aria-modal="true" aria-labelledby="bisect-title">
      <h3 id="bisect-title"></h3>
      <div class="confirm-lines"></div>
      <div class="bisect-answers"></div>
      <div class="industrial-popup-actions"></div>
    </div>`;
  const lines = overlay.querySelector(".confirm-lines") as HTMLElement;
  const answers = overlay.querySelector(".bisect-answers") as HTMLElement;
  const actions = overlay.querySelector(".industrial-popup-actions") as HTMLElement;
  let saved = load();
  let busy = false;

  const store = (next: Saved | null) => {
    saved = next;
    if (next) localStorage.setItem(KEY, JSON.stringify(next));
    else localStorage.removeItem(KEY);
    host.onChange();
  };
  const close = () => {
    document.removeEventListener("keydown", onKey);
    overlay.remove();
  };
  const onKey = (e: KeyboardEvent) => { if (e.key === "Escape" && !busy) close(); };
  const button = (label: string, className: string, run: () => unknown) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = className;
    b.textContent = i18n.t(label);
    b.addEventListener("click", async () => {
      if (busy) return;
      busy = true;
      overlay.querySelectorAll("button").forEach(x => { x.disabled = true; });
      try {
        await run();
      } finally {
        busy = false;
        if (overlay.isConnected) render();
      }
    });
    return b;
  };
  const say = (...texts: string[]) => lines.replaceChildren(...texts.map(text => {
    const p = document.createElement("p");
    p.textContent = text;
    return p;
  }));

  /** Yeni adım yalnız listesi oyuna yazılabildiyse geçerlidir. */
  const enter = async (next: Saved) => {
    const testing = bisectResult(next.state).kind === "testing";
    // Dosya izleyicisi değişikliği görmeden önce deneme listesi olduğu bilinmeli.
    const previous = saved;
    store({ ...next, written: true });
    if (!(await host.writeGame(testing ? testList(next.state, host.dependsOn) : next.before))) return store(previous);
    if (!testing) store({ ...next, written: false });
  };
  const finish = async () => {
    if (saved?.written && !(await host.writeGame(saved.before))) return;
    store(null);
    close();
  };
  const answer = (stillBroken: boolean) => {
    if (saved) return enter({ ...saved, state: answerBisect(saved.state, stillBroken), history: [...saved.history, saved.state] });
  };
  const undo = () => {
    if (saved && saved.history.length > 0) return enter({ ...saved, state: saved.history[saved.history.length - 1], history: saved.history.slice(0, -1) });
  };

  const intro = (full: string[]) => {
    const state = startBisect(full, host.canDisable, host.dependsOn);
    title.textContent = i18n.t("bisect_title");
    answers.replaceChildren();
    if (state.suspects.length < 2) {
      say(i18n.t("bisect_too_few"));
      actions.replaceChildren(button("validate_close", "btn-confirm", close));
      return;
    }
    say(
      i18n.t("bisect_intro").replace("{n}", String(state.suspects.length)).replace("{k}", String(stepsLeft(state))),
      i18n.t("bisect_save_warning")
    );
    actions.replaceChildren(
      button("popup_cancel", "btn-cancel", close),
      button("bisect_start", "btn-confirm", async () => {
        try {
          await enter({ state, history: [], before: await host.readGame(), written: false });
        } catch (err) {
          console.error("Oyunun listesi okunamadı:", err);
        }
      })
    );
  };

  const title = overlay.querySelector("h3") as HTMLElement;
  let full: string[] = [];
  const render = () => {
    if (!saved) return intro(full);
    const result = bisectResult(saved.state);
    const back = saved.history.length > 0 ? [button("bisect_undo", "btn-cancel", undo)] : [];
    if (result.kind === "testing") {
      const on = testList(saved.state, host.dependsOn).length;
      title.textContent = i18n.t("bisect_step").replace("{n}", String(saved.state.step)).replace("{k}", String(saved.state.step - 1 + stepsLeft(saved.state)));
      say(
        i18n.t("bisect_now").replace("{on}", String(on)).replace("{off}", String(saved.state.full.length - on)).replace("{n}", String(saved.state.suspects.length)),
        i18n.t("bisect_save_warning")
      );
      answers.replaceChildren(
        button("bisect_still", "lib-act", () => answer(true)),
        button("bisect_gone", "lib-act", () => answer(false))
      );
      actions.replaceChildren(
        button("bisect_stop", "btn-cancel", finish),
        ...back,
        button("bisect_play", "btn-confirm", () => host.play())
      );
      return;
    }
    answers.replaceChildren();
    if (result.kind === "none") {
      title.textContent = i18n.t("bisect_none_title");
      say(i18n.t("bisect_none"), i18n.t("bisect_restored"));
      actions.replaceChildren(...back, button("validate_close", "btn-confirm", finish));
      return;
    }
    const { id } = result;
    title.textContent = i18n.t("bisect_found_title");
    say(i18n.t("bisect_found").replace("{name}", host.nameOf(id)), i18n.t("bisect_restored"));
    actions.replaceChildren(
      ...back,
      button("validate_close", "btn-cancel", finish),
      button("mod_deactivate", "btn-confirm", async () => {
        await finish();
        host.deactivate(id);
      })
    );
  };

  if (!saved) {
    try {
      full = await host.fullList();
    } catch (err) {
      console.error("Oyun sırası hesaplanamadı:", err);
    }
  }
  render();
  document.addEventListener("keydown", onKey);
  document.body.append(overlay);
}
