/**
 * Uygulamanın kendi açılır listesi. Yerel <select> veri kaynağı olarak DOM'da kalır;
 * `value`, `change` ve dinamik <option> kullanan mevcut kod aynen çalışır.
 */
const GAP = 4;
const EDGE = 8;
const MAX_HEIGHT = 320;
const CLOSE_MS = 120;
const CHEVRON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>`;
const CHECK = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12l5 5L20 7"/></svg>`;

const nativeValue = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!;
let openMenu: { close: () => void } | null = null;
let nextId = 0;

export function enhanceSelects(root: ParentNode = document): void {
  root.querySelectorAll<HTMLSelectElement>("select:not([data-ui-select])").forEach(enhance);
}

function enhance(select: HTMLSelectElement): void {
  select.dataset.uiSelect = "";
  const menuId = `ui-select-menu-${nextId++}`;

  const trigger = document.createElement("button");
  trigger.type = "button";
  trigger.className = "ui-select";
  if (select.classList.contains("shelf-filter-select")) trigger.classList.add("ui-select--sm");
  if (select.classList.contains("w-full")) trigger.classList.add("ui-select--form");
  trigger.setAttribute("role", "combobox");
  trigger.setAttribute("aria-haspopup", "listbox");
  trigger.setAttribute("aria-expanded", "false");
  trigger.setAttribute("aria-controls", menuId);
  const label = document.createElement("span");
  label.className = "ui-select-label";
  const chevron = document.createElement("span");
  chevron.className = "ui-select-chevron";
  chevron.innerHTML = CHEVRON;
  trigger.append(label, chevron);
  select.after(trigger);

  const fieldLabel = select.parentElement?.querySelector(":scope > label")?.textContent?.trim() ?? "";

  const sync = () => {
    const text = select.selectedOptions[0]?.textContent ?? "";
    label.textContent = text;
    trigger.disabled = select.disabled;
    trigger.title = select.title;
    trigger.setAttribute("aria-label", [select.title || fieldLabel, text].filter(Boolean).join(": "));
  };

  Object.defineProperty(select, "value", {
    configurable: true,
    get: () => nativeValue.get!.call(select),
    set: (v: string) => {
      nativeValue.set!.call(select, v);
      sync();
    },
  });
  select.addEventListener("change", sync);
  new MutationObserver(sync).observe(select, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ["title", "disabled"],
  });
  sync();

  const open = () => {
    openMenu?.close();
    const options = Array.from(select.options);
    if (options.length === 0) return;
    let active = Math.max(0, select.selectedIndex);
    let typed = "";
    let typedAt = 0;

    const menu = document.createElement("div");
    menu.className = "ui-select-menu";
    menu.id = menuId;
    menu.setAttribute("role", "listbox");
    const items = options.map((option, i) => {
      const item = document.createElement("div");
      item.className = "ui-select-item";
      item.id = `${menuId}-${i}`;
      item.setAttribute("role", "option");
      item.setAttribute("aria-selected", String(i === select.selectedIndex));
      item.style.setProperty("--i", String(Math.min(i, 8)));
      const text = document.createElement("span");
      text.className = "ui-select-item-text";
      text.textContent = option.textContent;
      const check = document.createElement("span");
      check.className = "ui-select-check";
      check.innerHTML = CHECK;
      item.append(text, check);
      item.addEventListener("pointermove", () => active !== i && setActive(i, false));
      item.addEventListener("click", () => choose(i));
      menu.appendChild(item);
      return item;
    });
    document.body.appendChild(menu);

    // Yer sınırı: menü hiçbir koşulda pencere dışına taşmaz
    const rect = trigger.getBoundingClientRect();
    menu.style.minWidth = `${Math.min(rect.width, window.innerWidth - EDGE * 2)}px`;
    menu.style.maxWidth = `${window.innerWidth - EDGE * 2}px`;
    const below = window.innerHeight - rect.bottom - GAP - EDGE;
    const above = rect.top - GAP - EDGE;
    const wanted = Math.min(menu.offsetHeight, MAX_HEIGHT);
    const up = below < wanted && above > below;
    menu.style.maxHeight = `${Math.max(0, Math.min(MAX_HEIGHT, up ? above : below))}px`;
    menu.style.left = `${Math.max(EDGE, Math.min(rect.left, window.innerWidth - menu.offsetWidth - EDGE))}px`;
    if (up) menu.style.bottom = `${window.innerHeight - rect.top + GAP}px`;
    else menu.style.top = `${rect.bottom + GAP}px`;
    menu.classList.toggle("is-up", up);

    const listeners = new AbortController();
    const close = () => {
      if (openMenu !== handle) return;
      openMenu = null;
      listeners.abort();
      trigger.setAttribute("aria-expanded", "false");
      trigger.removeAttribute("aria-activedescendant");
      menu.removeAttribute("id");
      menu.classList.add("is-closing");
      setTimeout(() => menu.remove(), CLOSE_MS);
    };
    const handle = { close };
    openMenu = handle;

    function setActive(i: number, scroll = true) {
      items[active].classList.remove("is-active");
      active = i;
      items[active].classList.add("is-active");
      trigger.setAttribute("aria-activedescendant", items[active].id);
      if (scroll) items[active].scrollIntoView({ block: "nearest" });
    }

    function choose(i: number) {
      const changed = i !== select.selectedIndex;
      close();
      trigger.focus();
      if (!changed) return;
      select.selectedIndex = i;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    }

    const { signal } = listeners;
    trigger.addEventListener("keydown", (e) => {
      const last = items.length - 1;
      if (e.key === "ArrowDown") setActive(Math.min(last, active + 1));
      else if (e.key === "ArrowUp") setActive(Math.max(0, active - 1));
      else if (e.key === "Home") setActive(0);
      else if (e.key === "End") setActive(last);
      else if (e.key === "Enter" || (e.key === " " && !typed)) choose(active);
      else if (e.key === "Escape") close();
      else if (e.key === "Tab") return close();
      else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const now = Date.now();
        typed = now - typedAt > 700 ? e.key : typed + e.key;
        typedAt = now;
        const hit = options.findIndex((o) => (o.textContent ?? "").trim().toLocaleLowerCase().startsWith(typed.toLocaleLowerCase()));
        if (hit >= 0) setActive(hit);
      } else return;
      e.preventDefault();
      e.stopPropagation();
    }, { signal });
    document.addEventListener("pointerdown", (e) => {
      const target = e.target as Node;
      if (!menu.contains(target) && !trigger.contains(target)) close();
    }, { capture: true, signal });
    document.addEventListener("scroll", (e) => e.target !== menu && close(), { capture: true, signal });
    window.addEventListener("resize", close, { signal });
    window.addEventListener("blur", close, { signal });

    trigger.setAttribute("aria-expanded", "true");
    setActive(active);
  };

  trigger.addEventListener("click", () => {
    if (trigger.getAttribute("aria-expanded") === "true") openMenu?.close();
    else open();
  });
  trigger.addEventListener("keydown", (e) => {
    if (e.defaultPrevented || trigger.getAttribute("aria-expanded") === "true") return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      e.stopPropagation();
      open();
    }
  });
}
