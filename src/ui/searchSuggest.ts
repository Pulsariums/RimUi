/**
 * Arama kutusu geçmişi — tarayıcının yerel autofill menüsü yerine uygulamanın
 * kendi açılır listesi. Görünüm `ui-select-menu` / `ui-select-item` sınıflarını
 * kullanır; böylece tema ve yazı tipi ayarlarına kendiliğinden uyar.
 */
const MAX_ITEMS = 8;
const HISTORY_LIMIT = 12;
const GAP = 4;
const EDGE = 8;
const MAX_HEIGHT = 280;
const CLOSE_MS = 120;

function readHistory(storageKey: string): string[] {
  try {
    const raw = localStorage.getItem(storageKey);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed)
      ? parsed.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
      : [];
  } catch {
    return [];
  }
}

/** Sorguyu geçmişe ekler; tekrarları öne alır ve listeyi sınırlar. */
export function rememberSearch(storageKey: string, query: string): void {
  const q = query.trim();
  if (!q) return;
  const next = [q, ...readHistory(storageKey).filter((x) => x.toLocaleLowerCase() !== q.toLocaleLowerCase())]
    .slice(0, HISTORY_LIMIT);
  try {
    localStorage.setItem(storageKey, JSON.stringify(next));
  } catch {
    // Depolama kapalıysa geçmiş yalnız bu oturumda tutulur.
  }
}

export interface SearchSuggestOptions {
  storageKey: string;
  /** Seçilen değeri uygular. Verilmezse input/change olayları fırlatılır. */
  onSelect?: (value: string) => void;
  signal?: AbortSignal;
}

/** Arama kutusuna uygulama stiline uygun geçmiş menüsü bağlar. */
export function attachSearchHistory(input: HTMLInputElement | null, options: SearchSuggestOptions): void {
  if (!input) return;

  input.setAttribute("autocomplete", "off");
  input.setAttribute("autocorrect", "off");
  input.setAttribute("autocapitalize", "off");
  input.setAttribute("spellcheck", "false");
  input.setAttribute("role", "combobox");
  input.setAttribute("aria-autocomplete", "list");
  input.setAttribute("aria-expanded", "false");

  let menu: HTMLElement | null = null;
  let menuId: string | null = null;
  let items: string[] = [];
  let active = -1;
  let cleanup: AbortController | null = null;
  let closeTimer: number | null = null;

  const itemId = (i: number) => `${menuId}-${i}`;

  const close = () => {
    if (!menu) return;
    const el = menu;
    const controller = cleanup;
    menu = null;
    menuId = null;
    cleanup = null;
    items = [];
    active = -1;
    controller?.abort();
    input.setAttribute("aria-expanded", "false");
    input.removeAttribute("aria-activedescendant");
    el.classList.add("is-closing");
    closeTimer = window.setTimeout(() => {
      el.remove();
      closeTimer = null;
    }, CLOSE_MS);
  };

  const choose = (value: string) => {
    input.value = value;
    rememberSearch(options.storageKey, value);
    close();
    if (options.onSelect) {
      options.onSelect(value);
      return;
    }
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  };

  const setActive = (i: number) => {
    if (!menu || items.length === 0) return;
    active = Math.max(0, Math.min(i, items.length - 1));
    menu.querySelectorAll<HTMLElement>(".ui-select-item").forEach((el, idx) => {
      el.classList.toggle("is-active", idx === active);
    });
    const el = menu.querySelector<HTMLElement>(`#${CSS.escape(itemId(active))}`);
    el?.scrollIntoView({ block: "nearest" });
    if (active >= 0) input.setAttribute("aria-activedescendant", itemId(active));
  };

  const render = () => {
    const q = input.value.trim().toLocaleLowerCase();
    const history = readHistory(options.storageKey)
      .filter((x) => !q || x.toLocaleLowerCase().includes(q))
      .slice(0, MAX_ITEMS);
    if (history.length === 0) {
      close();
      return;
    }

    if (closeTimer !== null) {
      clearTimeout(closeTimer);
      closeTimer = null;
    }
    if (!menu) {
      cleanup?.abort();
      menu = document.createElement("div");
      menuId = `search-history-${Math.random().toString(36).slice(2, 8)}`;
      menu.className = "ui-select-menu";
      menu.id = menuId;
      menu.setAttribute("role", "listbox");
      cleanup = new AbortController();
      document.body.appendChild(menu);

      const { signal } = cleanup;
      document.addEventListener("pointerdown", (e) => {
        const target = e.target as Node;
        if (!menu?.contains(target) && target !== input) close();
      }, { capture: true, signal });
      window.addEventListener("resize", close, { signal });
      window.addEventListener("blur", close, { signal });
    }

    items = history;
    active = -1;
    input.setAttribute("aria-expanded", "true");
    input.removeAttribute("aria-activedescendant");
    menu.replaceChildren();
    history.forEach((value, i) => {
      const row = document.createElement("div");
      row.className = "ui-select-item";
      row.id = itemId(i);
      row.setAttribute("role", "option");
      row.setAttribute("aria-selected", "false");
      row.style.setProperty("--i", String(Math.min(i, 8)));
      const text = document.createElement("span");
      text.className = "ui-select-item-text";
      text.textContent = value;
      row.appendChild(text);
      row.addEventListener("pointermove", () => { if (active !== i) setActive(i); });
      row.addEventListener("click", (e) => {
        e.preventDefault();
        choose(value);
      });
      menu!.appendChild(row);
    });

    const rect = input.getBoundingClientRect();
    const maxAvailable = window.innerWidth - EDGE * 2;
    const width = Math.min(Math.max(rect.width, 220), 420, maxAvailable);
    menu.style.width = `${width}px`;
    menu.style.minWidth = `${Math.min(220, maxAvailable)}px`;
    menu.style.maxWidth = `${maxAvailable}px`;
    const below = window.innerHeight - rect.bottom - GAP - EDGE;
    const above = rect.top - GAP - EDGE;
    const wanted = Math.min(menu.offsetHeight, MAX_HEIGHT);
    const up = below < wanted && above > below;
    menu.style.maxHeight = `${Math.max(0, Math.min(MAX_HEIGHT, up ? above : below))}px`;
    menu.style.left = `${Math.max(EDGE, Math.min(rect.left, window.innerWidth - menu.offsetWidth - EDGE))}px`;
    if (up) {
      menu.style.top = "";
      menu.style.bottom = `${window.innerHeight - rect.top + GAP}px`;
    } else {
      menu.style.bottom = "";
      menu.style.top = `${rect.bottom + GAP}px`;
    }
    menu.classList.toggle("is-up", up);
  };

  input.addEventListener("focus", render, { signal: options.signal });
  input.addEventListener("input", render, { signal: options.signal });
  input.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") {
      if (!menu) render();
      if (!menu) return;
      e.preventDefault();
      setActive(active + 1);
    } else if (e.key === "ArrowUp") {
      if (!menu) return;
      e.preventDefault();
      setActive(active - 1);
    } else if (e.key === "Escape") {
      close();
    } else if (e.key === "Tab") {
      close();
    } else if (e.key === "Enter") {
      if (menu && active >= 0 && items[active]) {
        e.preventDefault();
        choose(items[active]);
      } else {
        rememberSearch(options.storageKey, input.value);
        close();
      }
    }
  }, { signal: options.signal });
  input.addEventListener("blur", () => {
    // Tıklama olayı blur'dan sonra geldiği için kısa gecikmeyle kapat.
    window.setTimeout(() => {
      if (document.activeElement !== input) close();
    }, 120);
  }, { signal: options.signal });
}
